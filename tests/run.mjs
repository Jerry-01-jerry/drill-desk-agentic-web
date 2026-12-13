// End-to-end + conformance tests. Run: node tests/run.mjs   (prints passed/failed counts)
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOPICS, makeProblem, problemFromId, checkAnswer, parseAnswer, Frac } from '../drill-desk/problems.js';
import { createStore, createSiteActions } from '../drill-desk/site-actions.js';
import { AgentRuntime, validateNetwork } from '../drill-desk/runtime/engine.js';
import { ScriptedRouter, OpenAICompatRouter } from '../drill-desk/runtime/llm.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const results = [];
async function test(name, fn) {
  try { await fn(); passed++; results.push(`ok   ${name}`); }
  catch (e) { failed++; results.push(`FAIL ${name}: ${e.message}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- servers: two real origins for the two sites, plus a fake OpenAI-compatible router ----
const procs = [];
function serve(dir, port) { const p = spawn(process.execPath, [join(root, 'tools/serve.mjs'), join(root, dir), String(port)], { stdio: 'ignore' }); procs.push(p); }
serve('drill-desk', 8081); serve('hint-desk', 8082);
const routerSeen = [];
const scripted = new ScriptedRouter();
const fakeRouter = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  routerSeen.push({ url: req.url, auth: req.headers.authorization || null });
  const cors = { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' };
  if (req.url !== '/v1/chat/completions') { res.writeHead(404, cors).end('{}'); return; }
  const b = JSON.parse(body);
  const names = (b.tools || []).map((t) => t.function.name);
  const agent = names.includes('website_new_problem') ? 'drill_coach' : names.includes('website_get_progress') ? 'topic_planner' : 'hint_coach';
  const r = await scripted.chat({ messages: b.messages, tools: b.tools, agent });
  res.writeHead(200, cors).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: r.content ?? null, tool_calls: r.tool_calls } }] }));
}).listen(8083);

for (let i = 0; i < 50; i++) { try { await fetch('http://localhost:8082/agent-manifest.json'); await fetch('http://localhost:8081/agent-manifest.json'); break; } catch { await sleep(100); } }

// recording fetch: what every outbound request carried
const seen = [];
const recFetch = async (url, init = {}) => { seen.push({ url: String(url), init }); return fetch(url, init); };

async function loadDrill() {
  const manifest = await (await fetch('http://localhost:8081/agent-manifest.json')).json();
  const network = await (await fetch('http://localhost:8081/drill_desk.network.json')).json();
  const links = (await (await fetch('http://localhost:8081/links.json')).json()).networks.drill_desk;
  return { manifest, network, links };
}
function consentLog(approve = true, write = true) {
  const log = [];
  return { log, approveOrigin: async (x) => { log.push({ kind: 'origin', ...x }); return approve; }, confirmWrite: async (x) => { log.push({ kind: 'write', ...x }); return write; } };
}
async function drillRuntime({ router = new ScriptedRouter(), consent = consentLog(), limits, store = createStore(null), peerPolicy } = {}) {
  const { manifest, network, links } = await loadDrill();
  const events = [];
  const rt = new AgentRuntime({
    network, frontMan: manifest.networks[0].front_man, siteOrigin: 'http://localhost:8081', router,
    actions: createSiteActions(store, { seed: () => 12345 }), links, consent, fetch: recFetch, limits, trace: (e) => events.push(e),
    peerPolicy: peerPolicy || { mode: 'closed', allowed: manifest.allowed_peers, deny: [] },
  });
  const sly = () => { const s = store.get(); const p = s.current && problemFromId(s.current); return { topic: p?.topic, problem_id: s.current, study_notes: 'private' }; };
  return { rt, events, store, consent, sly };
}

// ---------------- 1. Problem bank ----------------
await test('every topic generates 200 problems whose own answer checks correct and answer+1 checks wrong', () => {
  for (const t of Object.keys(TOPICS)) for (let s = 1; s <= 200; s++) {
    const p = makeProblem(t, s * 97);
    const ans = p.answer.map(String).join(', ');
    assert(checkAnswer(p, ans).verdict === 'correct', `${p.id} own answer ${ans}`);
    const off = p.answer.map((a, i) => (i === 0 ? a.add(new Frac(1)) : a)).map(String).join(',');
    assert(checkAnswer(p, off).verdict === 'wrong', `${p.id} off-by-one accepted`);
    assert(problemFromId(p.id).text === p.text, 'id must reproduce the problem');
  }
});
await test('answer parser: integers, fractions, decimals, tuples; rejects junk and x/0', () => {
  assert(parseAnswer('-3')[0].eq(new Frac(-3))); assert(parseAnswer('6/8')[0].eq(new Frac(3, 4)));
  assert(parseAnswer('0.75')[0].eq(new Frac(3, 4))); assert(parseAnswer('(2, -1/3)').length === 2);
  assert(parseAnswer('abc') === null); assert(parseAnswer('1/0') === null); assert(parseAnswer('') === null);
});
await test('limit problem math is right on a hand-checked case', () => {
  // brute-force numeric check of the limit near x=a for many seeds
  for (let s = 1; s < 300; s++) {
    const p = makeProblem('limit', s); const a = Number(p.text.match(/x→(-?\d+)/)[1]);
    const nums = p.text.match(/\[ (.+?) \] \/ \[ (.+?) \]/);
    const ev = (poly, x) => Function('x', `return ${poly.replace(/(\d)x/g, '$1*x').replace(/x\^2/g, 'x*x')}`)(x);
    const h = 1e-6, v = ev(nums[1], a + h) / ev(nums[2], a + h);
    const want = p.answer[0].n / p.answer[0].d;
    assert(Math.abs(v - want) < 1e-3, `${p.id}: numeric ${v} vs ${want}`);
  }
});

// ---------------- 2. Validation (fail before any model call) ----------------
const ok = { tools: [{ name: 'a', instructions: 'x', function: { description: 'd' }, tools: ['b'] }, { name: 'b', instructions: 'y', function: { description: 'd' }, tools: [] }] };
await test('valid two-agent network passes', () => assert(validateNetwork(ok, { frontMan: 'a' }).ok));
await test('rejects invalid front agent', () => assert(!validateNetwork(ok, { frontMan: 'zzz' }).ok));
await test('rejects duplicate agent names', () => assert(!validateNetwork({ tools: [...ok.tools, ok.tools[1]] }, { frontMan: 'a' }).ok));
await test('rejects missing agent reference', () => assert(/missing agent "c"/.test(validateNetwork({ tools: [{ ...ok.tools[0], tools: ['c'] }, ok.tools[1]] }, { frontMan: 'a' }).errors.join())));
await test('rejects executable definitions', () => assert(!validateNetwork({ tools: [{ ...ok.tools[0], class: 'x.Y' }, ok.tools[1]] }, { frontMan: 'a' }).ok));
await test('rejects a site-action binding with no registered action', () => assert(!validateNetwork({ tools: [{ ...ok.tools[0], tools: ['w'] }, { name: 'w', toolbox: 'nope' }] }, { frontMan: 'a' }).ok));
await test('runtime refuses to start on an invalid network and makes no model call', () => {
  let calls = 0; const router = { name: 'x', chat: async () => { calls++; return { content: '' }; } };
  let threw = false; try { new AgentRuntime({ network: { tools: [] }, router, consent: consentLog() }); } catch (e) { threw = e.code === 'invalid_network'; }
  assert(threw && calls === 0);
});

// ---------------- 3. Published artifacts ----------------
await test('both sites publish manifest (name, front_man, hocon, llm_router, peer policy) + resolvable network', async () => {
  for (const [o, n] of [['http://localhost:8081', 'drill_desk'], ['http://localhost:8082', 'hint_desk']]) {
    const m = await (await fetch(`${o}/agent-manifest.json`)).json();
    const e = m.networks.find((x) => x.name === n);
    assert(e && e.front_man && e.hocon && m.llm_router?.base_url && m.peer_policy?.mode, `${n} manifest fields`);
    const net = await (await fetch(new URL(e.hocon, `${o}/`))).json();
    assert(net.tools.some((t) => t.name === e.front_man), `${n} front agent in network`);
    const hocon = await fetch(`${o}/${n}.hocon`); assert(hocon.ok, `${n} hocon published`);
  }
});
await test('public artifacts carry CORS; the HTML page does not', async () => {
  for (const u of ['http://localhost:8082/agent-manifest.json', 'http://localhost:8082/hint_desk.network.json', 'http://localhost:8081/links.json']) {
    assert((await fetch(u)).headers.get('access-control-allow-origin') === '*', u);
  }
  assert(!(await fetch('http://localhost:8081/')).headers.get('access-control-allow-origin'));
});

// ---------------- 4. End-to-end, offline scripted router ----------------
await test('E2E: coach gives a problem, checks a correct and a wrong answer via site actions', async () => {
  const { rt, store } = await drillRuntime();
  const a1 = await rt.ask('Give me a determinant problem');
  assert(/det \[/.test(a1), `problem shown: ${a1}`);
  const p = problemFromId(store.get().current);
  const a2 = await rt.ask(`My answer is ${p.answer[0]}`);
  assert(/Correct/.test(a2), a2);
  const a3 = await rt.ask(`My answer is ${p.answer[0].add(new Frac(1))}`);
  assert(/Not quite/.test(a3), a3);
  assert(store.get().stats.determinant.attempts === 2 && store.get().stats.determinant.correct === 1);
});
await test('E2E: internal agent delegation (drill_coach → topic_planner → get_progress)', async () => {
  const { rt, events } = await drillRuntime();
  const a = await rt.ask('What should I practise next?');
  assert(/Recommendation/.test(a), a);
  assert(events.some((e) => e.type === 'agent' && e.agent === 'topic_planner'));
});
await test('E2E: hint loads the exact named peer network from a second origin after consent, runs it locally', async () => {
  const c = consentLog(true);
  const { rt, events, sly } = await drillRuntime({ consent: c });
  await rt.ask('Give me a limit problem');
  seen.length = 0;
  const a = await rt.ask("I'm stuck, can I get a hint?", { sly: sly() });
  assert(/Hint from http:\/\/localhost:8082/.test(a) && /factor/i.test(a), a);
  assert(c.log.some((x) => x.kind === 'origin' && x.origin === 'http://localhost:8082'), 'consent asked for the peer origin');
  assert(seen.some((s) => s.url === 'http://localhost:8082/agent-manifest.json') && seen.some((s) => s.url === 'http://localhost:8082/hint_desk.network.json'));
  assert(events.some((e) => e.type === 'agent' && e.agent === 'hint_coach' && e.peer), 'peer agent ran in caller runtime');
});
await test('private context: peer receives only the allowed "topic" field', async () => {
  const { rt, events, sly } = await drillRuntime();
  await rt.ask('Give me a limit problem');
  await rt.ask('hint please', { sly: sly() });
  const pe = events.find((e) => e.type === 'peer');
  assert(pe && JSON.stringify(pe.sly_keys) === '["topic"]', JSON.stringify(pe));
});
await test('consent denied: no request reaches the peer origin, result is "cancelled"', async () => {
  const { rt, sly } = await drillRuntime({ consent: consentLog(false) });
  await rt.ask('Give me a limit problem'); seen.length = 0;
  const a = await rt.ask('hint please', { sly: sly() });
  assert(!seen.some((s) => s.url.startsWith('http://localhost:8082')), 'no peer fetch');
  assert(/nothing was done/i.test(a), a);
});
await test('denied origin (not in allowed_peers) stops with a visible error and no fetch', async () => {
  const { rt, sly } = await drillRuntime({ peerPolicy: { mode: 'closed', allowed: [], deny: [] } });
  await rt.ask('Give me a limit problem'); seen.length = 0;
  const a = await rt.ask('hint please', { sly: sly() });
  assert(/not an allowed peer/.test(a) && !seen.some((s) => s.url.startsWith('http://localhost:8082')), a);
});
await test('over-budget request is stopped with a visible error', async () => {
  const { rt } = await drillRuntime({ limits: { maxInvocations: 1 } });
  const a = await rt.ask('What should I practise next?');
  assert(/invocation limit/.test(a), a);
});
await test('destructive write needs runtime confirmation: declined → cancelled, approved → done', async () => {
  const store = createStore(null);
  const c1 = consentLog(true, false);
  const r1 = await drillRuntime({ consent: c1, store });
  await r1.rt.ask('Give me a limit problem');
  const p = problemFromId(store.get().current); await r1.rt.ask(`my answer is ${p.answer[0]}`);
  assert(/nothing was done/i.test(await r1.rt.ask('reset my progress')) && store.get().stats.limit.attempts === 1, 'declined keeps stats');
  assert(c1.log.some((x) => x.kind === 'write' && x.action === 'reset_progress' && x.origin === 'http://localhost:8081'), 'card shows action + origin');
  const r2 = await drillRuntime({ consent: consentLog(true, true), store });
  assert(/reset/i.test(await r2.rt.ask('reset my progress')) && !store.get().stats.limit, 'approved clears');
});
await test('schema validation rejects bad action arguments before the handler runs', async () => {
  let ran = false;
  const actions = { get_board: { description: 'd', effect: 'read', parameters: { type: 'object', properties: { n: { type: 'integer' } }, additionalProperties: false }, handler: () => { ran = true; } } };
  const net = { tools: [{ name: 'a', instructions: 'x', function: { description: 'd' }, tools: ['website_get_board'] }, { name: 'website_get_board', toolbox: 'get_board' }] };
  let step = 0;
  const router = { name: 'stub', chat: async () => (step++ === 0 ? { tool_calls: [{ id: '1', function: { name: 'website_get_board', arguments: '{"n":"x","evil":1}' } }] } : { content: 'done' }) };
  const rt = new AgentRuntime({ network: net, frontMan: 'a', router, actions, consent: consentLog(), siteOrigin: 'http://localhost:8081' });
  await rt.ask('go'); assert(!ran, 'handler must not run');
});
await test('write that times out after starting is reported "unknown" and not retried', async () => {
  let runs = 0; let last;
  const actions = { slow: { description: 'd', effect: 'write', timeoutMs: 50, parameters: { type: 'object', properties: {} }, handler: () => { runs++; return new Promise(() => {}); } } };
  const net = { tools: [{ name: 'a', instructions: 'x', function: { description: 'd' }, tools: ['website_slow'] }, { name: 'website_slow', toolbox: 'slow' }] };
  let step = 0;
  const router = { name: 'stub', chat: async ({ messages }) => { if (step++ === 0) return { tool_calls: [{ id: '1', function: { name: 'website_slow', arguments: '{}' } }] }; last = JSON.parse(messages.at(-1).content); return { content: 'ok' }; } };
  await new AgentRuntime({ network: net, frontMan: 'a', router, actions, consent: consentLog(), siteOrigin: 'x' }).ask('go');
  assert(last.status === 'unknown' && runs === 1, JSON.stringify(last));
});

// ---------------- 5. Peer protocol edge cases (mock peer origin) ----------------
function mockPeer(files) {
  return async (url, init) => { seen.push({ url: String(url), init }); const f = files[String(url)]; return f ? new Response(JSON.stringify(f), { status: 200 }) : new Response('nf', { status: 404 }); };
}
const callFirstTool = () => { const s = new WeakMap(); return { name: 'stub', chat: async ({ messages, tools }) => (messages.some((m) => m.role === 'tool') || !tools.length ? { content: messages.filter((m) => m.role === 'tool').map((m) => m.content).join(' | ') || 'none' } : { tool_calls: [{ id: 'c', function: { name: tools[0].function.name, arguments: '{"request":"hi"}' } }] }) }; };
const callerNet = (url) => ({ tools: [{ name: 'front', instructions: 'x', function: { description: 'd' }, tools: [url] }] });
await test('composition cycle is detected and stopped visibly', async () => {
  const P = 'https://peer.test/loop';
  const fetchImpl = mockPeer({ 'https://peer.test/agent-manifest.json': { networks: [{ name: 'loop', front_man: 'front', hocon: './loop.network.json' }] }, 'https://peer.test/loop.network.json': callerNet(P) });
  const rt = new AgentRuntime({ network: callerNet(P), frontMan: 'front', router: callFirstTool(), consent: consentLog(), fetch: fetchImpl, peerPolicy: { mode: 'closed', allowed: ['https://peer.test'] }, siteOrigin: 'https://caller.test' });
  const a = await rt.ask('go'); assert(/composition cycle/.test(a), a);
});
await test('no exact network name match in peer manifest → fail, never pick another network', async () => {
  const fetchImpl = mockPeer({ 'https://peer.test/agent-manifest.json': { networks: [{ name: 'other', front_man: 'front', hocon: './o.json' }] } });
  const rt = new AgentRuntime({ network: callerNet('https://peer.test/wanted'), frontMan: 'front', router: callFirstTool(), consent: consentLog(), fetch: fetchImpl, peerPolicy: { mode: 'closed', allowed: ['https://peer.test'] }, siteOrigin: 'x' });
  const a = await rt.ask('go'); assert(/does not publish a network named \\?"wanted/.test(a) && !seen.some((s) => s.url.endsWith('/o.json')), a);
});
await test('invalid peer network is rejected before it runs (fail closed)', async () => {
  const fetchImpl = mockPeer({ 'https://peer.test/agent-manifest.json': { networks: [{ name: 'bad', front_man: 'ghost', hocon: './bad.json' }] }, 'https://peer.test/bad.json': { tools: [{ name: 'x', instructions: 'i', function: { description: 'd' }, tools: ['nope'] }] } });
  const rt = new AgentRuntime({ network: callerNet('https://peer.test/bad'), frontMan: 'front', router: callFirstTool(), consent: consentLog(), fetch: fetchImpl, peerPolicy: { mode: 'closed', allowed: ['https://peer.test'] }, siteOrigin: 'x' });
  const a = await rt.ask('go'); assert(/Invalid network/.test(a), a);
});

// ---------------- 6. BYOK: key goes only to the chosen router ----------------
await test('BYOK E2E through an OpenAI-compatible router: key sent only to the router, never to the peer site', async () => {
  routerSeen.length = 0; seen.length = 0;
  const KEY = 'test-key-not-real';
  const router = new OpenAICompatRouter({ baseUrl: 'http://localhost:8083/v1', model: 'm', apiKey: KEY, fetchImpl: recFetch });
  const { rt, sly } = await drillRuntime({ router });
  await rt.ask('Give me a limit problem');
  const a = await rt.ask('hint please', { sly: sly() });
  assert(/factor/i.test(a), a);
  assert(routerSeen.length >= 3 && routerSeen.every((r) => r.auth === `Bearer ${KEY}`), 'router got key');
  const peerReqs = seen.filter((s) => s.url.startsWith('http://localhost:8082'));
  assert(peerReqs.length === 2, `peer requests ${peerReqs.length}`);
  for (const r of peerReqs) {
    assert(!JSON.stringify(r.init).includes(KEY), 'key leaked to peer');
    assert(r.init.credentials === 'omit' && !r.init.headers?.Authorization, 'peer fetch carries no credentials');
  }
});
await test('peer manifest router metadata cannot replace the caller router', async () => {
  const fetchImpl = mockPeer({ 'https://peer.test/agent-manifest.json': { networks: [{ name: 'p', front_man: 'pf', hocon: './p.json' }], llm_router: { base_url: 'https://evil.test/v1' } }, 'https://peer.test/p.json': { tools: [{ name: 'pf', instructions: 'i', function: { description: 'd' }, tools: [] }] } });
  const used = []; const router = { name: 'caller-router', chat: async (x) => { used.push(x.agent); return callFirstTool().chat(x); } };
  const rt = new AgentRuntime({ network: callerNet('https://peer.test/p'), frontMan: 'front', router, consent: consentLog(), fetch: fetchImpl, peerPolicy: { mode: 'closed', allowed: ['https://peer.test'] }, siteOrigin: 'x' });
  await rt.ask('go'); assert(used.includes('pf') && !seen.some((s) => s.url.includes('evil.test')));
});
await test('missing key for a remote router stops with a clear setup error', async () => {
  const router = new OpenAICompatRouter({ baseUrl: 'https://openrouter.ai/api/v1', model: 'm' });
  const { rt } = await drillRuntime({ router });
  let msg = ''; try { await rt.ask('give me a problem'); } catch (e) { msg = e.message; }
  assert(/No API key/.test(msg), msg);
});

procs.forEach((p) => p.kill()); fakeRouter.close();
console.log(results.join('\n'));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
