// Drill Desk browser runtime — an independent, dependency-free implementation of
// the Open Agentic Web MVP Profile 0.3 runtime behaviour:
//   parse + validate a resolved Neuro SAN network, run the agent loop with tool
//   calls and agent-to-agent delegation, dispatch registered site actions with
//   schema validation and runtime-owned write confirmation, load exact named
//   peer networks from other origins after consent, filter private context
//   (sly_data) deny-by-default, and enforce execution limits.
// Works in the browser and in Node (fetch, router, consent and actions are injected).

export const DEFAULT_LIMITS = Object.freeze({
  maxDepth: 3,            // composition depth (peer hops + agent delegation)
  maxInvocations: 24,     // total agent invocations per user turn
  maxRemoteCalls: 4,      // peer manifest/network loads per user turn
  maxSteps: 8,            // model calls per agent invocation
  maxElapsedMs: 120000,   // wall clock per user turn
  historyTurns: 12,       // bounded conversation history kept for the front agent
});

export class RuntimeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_\-]{0,63}$/;
const isUrl = (s) => typeof s === 'string' && /^https?:\/\//.test(s);

// ---------- Validation ----------
export function validateNetwork(net, { frontMan, actionNames = [], links = {} } = {}) {
  const errors = [];
  if (!net || typeof net !== 'object' || Array.isArray(net)) return { ok: false, errors: ['network is not an object'] };
  if (!Array.isArray(net.tools) || net.tools.length === 0) return { ok: false, errors: ['network has no "tools" list'] };
  const agents = new Map();
  for (const [i, t] of net.tools.entries()) {
    if (!t || typeof t.name !== 'string' || !NAME_RE.test(t.name)) { errors.push(`tools[${i}] has an invalid name`); continue; }
    if (agents.has(t.name)) errors.push(`duplicate agent "${t.name}"`);
    if (t.class || t.code || t.module) errors.push(`agent "${t.name}" declares executable code, which this runtime does not run`);
    agents.set(t.name, t);
  }
  const front = frontMan || net.tools[0]?.name;
  const fm = agents.get(front);
  if (!fm) errors.push(`front agent "${front}" is not defined`);
  else if (typeof fm.instructions !== 'string') errors.push(`front agent "${front}" has no instructions`);
  const actions = new Set(actionNames);
  for (const t of agents.values()) {
    if (t.toolbox) { // site action binding
      if (!actions.has(t.toolbox)) errors.push(`agent "${t.name}" binds unknown site action "${t.toolbox}"`);
      continue;
    }
    if (typeof t.instructions !== 'string') errors.push(`agent "${t.name}" has no instructions`);
    if (!t.function || typeof t.function.description !== 'string') errors.push(`agent "${t.name}" has no function.description`);
    for (const ref of t.tools || []) {
      if (typeof ref !== 'string') { errors.push(`agent "${t.name}" has a non-string tool reference`); continue; }
      if (isUrl(ref)) continue;
      if (agents.has(ref)) continue;
      if (links[ref]) continue;
      errors.push(`agent "${t.name}" references missing agent "${ref}"`);
    }
  }
  return { ok: errors.length === 0, errors, agents, front };
}

// ---------- Minimal JSON Schema check (types, required, enum, bounds) ----------
export function checkArgs(schema, args, path = 'args') {
  const errs = [];
  if (!schema) return errs;
  const type = schema.type;
  const t = Array.isArray(args) ? 'array' : args === null ? 'null' : typeof args;
  if (type === 'integer') { if (!Number.isInteger(args)) errs.push(`${path} must be an integer`); }
  else if (type === 'number') { if (typeof args !== 'number' || !Number.isFinite(args)) errs.push(`${path} must be a number`); }
  else if (type && type !== t) { errs.push(`${path} must be ${type}`); return errs; }
  if (schema.enum && !schema.enum.includes(args)) errs.push(`${path} must be one of ${schema.enum.join(', ')}`);
  if (typeof args === 'string' && schema.maxLength && args.length > schema.maxLength) errs.push(`${path} is too long`);
  if (typeof args === 'number' && schema.minimum !== undefined && args < schema.minimum) errs.push(`${path} is below ${schema.minimum}`);
  if (typeof args === 'number' && schema.maximum !== undefined && args > schema.maximum) errs.push(`${path} is above ${schema.maximum}`);
  if (type === 'object') {
    for (const r of schema.required || []) if (args[r] === undefined) errs.push(`${path}.${r} is required`);
    for (const [k, v] of Object.entries(args)) {
      if (schema.properties?.[k]) errs.push(...checkArgs(schema.properties[k], v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k} is not allowed`);
    }
  }
  return errs;
}

// ---------- Private context ----------
export function filterSly(sly, allowList) {
  const out = {};
  if (!sly || !Array.isArray(allowList)) return out;
  for (const k of allowList) if (Object.prototype.hasOwnProperty.call(sly, k)) out[k] = sly[k];
  return out;
}
const allowFor = (tool, dir) => tool?.allow?.[dir]?.sly_data || [];

export function toolName(ref) { // model-visible function name for a reference
  const base = isUrl(ref) ? ref.replace(/\/+$/, '').split('/').pop() : ref;
  return base.replace(/[^A-Za-z0-9_\-]/g, '_').slice(0, 64);
}

// ---------- Peer resolution ----------
export function splitPeerUrl(url) {
  const u = new URL(url);
  const parts = u.pathname.replace(/\/+$/, '').split('/');
  const name = parts.pop();
  if (!name) throw new RuntimeError('bad_peer_url', `peer URL ${url} has no network name`);
  const base = `${u.origin}${parts.join('/')}/`;
  return { origin: u.origin, base, name };
}

// ---------- Runtime ----------
export class AgentRuntime {
  constructor(opts) {
    this.network = opts.network;
    this.frontMan = opts.frontMan;
    this.siteOrigin = opts.siteOrigin;                 // origin hosting this runtime
    this.router = opts.router;                         // { name, chat({model,messages,tools,agent}) }
    this.actions = opts.actions || {};                 // name -> {description, parameters, effect, handler}
    this.links = opts.links || {};                     // symbolic name -> peer URL
    this.peerPolicy = opts.peerPolicy || { mode: 'closed', allowed: [], deny: [] };
    this.consent = opts.consent;                       // { approveOrigin({origin,purpose}), confirmWrite({action,origin,args}) }
    this.fetch = opts.fetch || ((...a) => fetch(...a));
    this.limits = { ...DEFAULT_LIMITS, ...(opts.limits || {}) };
    this.trace = opts.trace || (() => {});
    this.isPeer = !!opts.isPeer;
    this.peerChain = opts.peerChain || [];
    this.history = [];
    const v = validateNetwork(this.network, { frontMan: this.frontMan, actionNames: Object.keys(this.actions), links: this.links });
    if (!v.ok) throw new RuntimeError('invalid_network', `Invalid network: ${v.errors.join('; ')}`);
    this.agents = v.agents; this.frontMan = v.front;
  }

  // One user turn against the front agent.
  async ask(text, { sly = {}, budget } = {}) {
    const b = budget || { invocations: 0, remote: 0, started: Date.now() };
    const fm = this.agents.get(this.frontMan);
    this.trace({ type: 'turn', router: this.router.name, agent: this.frontMan, peer: this.isPeer });
    const answer = await this.invoke(fm, text, sly, 0, b, this.isPeer ? [] : this.history);
    if (!this.isPeer) {
      this.history.push({ role: 'user', content: text }, { role: 'assistant', content: answer });
      this.history = this.history.slice(-2 * this.limits.historyTurns);
    }
    return answer;
  }

  checkBudget(b, depth) {
    if (depth > this.limits.maxDepth) throw new RuntimeError('over_budget', `composition depth limit (${this.limits.maxDepth}) reached`);
    if (b.invocations >= this.limits.maxInvocations) throw new RuntimeError('over_budget', `agent invocation limit (${this.limits.maxInvocations}) reached`);
    if (Date.now() - b.started > this.limits.maxElapsedMs) throw new RuntimeError('over_budget', 'time limit for this request reached');
  }

  modelTools(agent) {
    const tools = []; const map = {};
    for (const ref of agent.tools || []) {
      const target = this.agents.get(ref);
      const fname = toolName(ref);
      if (target?.toolbox) {
        const act = this.actions[target.toolbox];
        tools.push({ type: 'function', function: { name: fname, description: act.description, parameters: act.parameters || { type: 'object', properties: {} } } });
        map[fname] = { kind: 'action', ref, tool: target, caller: agent, action: act, actionName: target.toolbox };
      } else if (target) {
        tools.push({ type: 'function', function: { name: fname, description: target.function.description, parameters: target.function.parameters || { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] } } });
        map[fname] = { kind: 'agent', ref, tool: target, caller: agent };
      } else {
        const url = isUrl(ref) ? ref : this.links[ref];
        const label = this.network.link_labels?.[url] || ref;
        tools.push({ type: 'function', function: { name: fname, description: `Ask the ${label} agent site (another website). Send a short self-contained request.`, parameters: { type: 'object', properties: { request: { type: 'string', maxLength: 400 } }, required: ['request'] } } });
        map[fname] = { kind: 'peer', ref, url, caller: agent };
      }
    }
    return { tools, map };
  }

  async invoke(agent, request, sly, depth, b, history = []) {
    this.checkBudget(b, depth);
    b.invocations++;
    this.trace({ type: 'agent', agent: agent.name, depth, peer: this.isPeer });
    const { tools, map } = this.modelTools(agent);
    const sys = (agent.instructions || '').replace(/\{(\w+)\}/g, (m, k) => this.network.commondefs?.replacement_strings?.[k] ?? m);
    const messages = [{ role: 'system', content: sys }, ...history, { role: 'user', content: String(request) }];
    const model = this.network.llm_config?.model_name;
    const maxSteps = Math.min(this.network.max_steps || this.limits.maxSteps, this.limits.maxSteps);
    for (let step = 0; step < maxSteps; step++) {
      if (Date.now() - b.started > this.limits.maxElapsedMs) throw new RuntimeError('over_budget', 'time limit for this request reached');
      const reply = await this.router.chat({ model, messages, tools, agent: agent.name, sly: undefined });
      const calls = reply.tool_calls || [];
      if (!calls.length) return reply.content ?? '';
      messages.push({ role: 'assistant', content: reply.content ?? null, tool_calls: calls });
      for (const call of calls) {
        const result = await this.dispatch(call, map, sly, depth, b);
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    return 'I stopped because this request needed more steps than allowed.';
  }

  async dispatch(call, map, sly, depth, b) {
    const name = call.function?.name; const entry = map[name];
    let args;
    try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments || '{}') : (call.function.arguments || {}); }
    catch { return { status: 'error', error: `Error from tool: arguments for ${name} are not valid JSON` }; }
    if (!entry) { this.trace({ type: 'error', message: `unknown tool ${name}` }); return { status: 'error', error: `Error from tool: ${name} is not available to this agent` }; }
    try {
      if (entry.kind === 'agent') {
        const down = filterSly(sly, allowFor(entry.caller, 'to_downstream'));
        const text = await this.invoke(entry.tool, args.request ?? JSON.stringify(args), down, depth + 1, b);
        return { status: 'succeeded', result: text };
      }
      if (entry.kind === 'action') return await this.runAction(entry, args, sly);
      if (entry.kind === 'peer') return await this.callPeer(entry, args, sly, depth, b);
    } catch (e) {
      this.trace({ type: 'error', message: e.message, code: e.code });
      if (e.code === 'over_budget' || e.code === 'cycle') return { status: 'error', error: `Error from tool: stopped — ${e.message}` };
      return { status: 'error', error: `Error from tool: ${e.message}` };
    }
  }

  async runAction(entry, args, sly) {
    const { action, actionName } = entry;
    const errs = checkArgs(action.parameters, args);
    if (errs.length) { this.trace({ type: 'action', action: actionName, status: 'rejected', errors: errs }); return { status: 'error', error: `Error from tool: ${errs.join('; ')}` }; }
    if (action.effect === 'write' || action.effect === 'irreversible') {
      const ok = await this.consent.confirmWrite({ action: actionName, origin: this.siteOrigin, args, description: action.description });
      this.trace({ type: 'consent', kind: 'write', action: actionName, approved: !!ok });
      if (!ok) return { status: 'cancelled', result: { ok: false, reason: 'The visitor declined.' } };
    }
    const requestId = `req_${Math.random().toString(36).slice(2, 10)}`;
    try {
      const result = await withTimeout(Promise.resolve(action.handler(args, { sly, requestId })), action.timeoutMs || 15000);
      this.trace({ type: 'action', action: actionName, status: 'succeeded', requestId, args });
      return { status: 'succeeded', request_id: requestId, result };
    } catch (e) {
      const unknown = action.effect !== 'read' && e.code === 'timeout';
      this.trace({ type: 'action', action: actionName, status: unknown ? 'unknown' : 'failed', requestId, message: e.message });
      if (unknown) return { status: 'unknown', request_id: requestId, result: { ok: false, reason: 'Timed out after the change began; it may or may not have happened. Not retried.' } };
      return { status: 'error', error: `Error from tool: ${e.message}` };
    }
  }

  originAllowed(origin) {
    const p = this.peerPolicy;
    if ((p.deny || []).includes(origin)) return false;
    if (p.mode === 'open') return true;
    return (p.allowed || []).includes(origin);
  }

  async callPeer(entry, args, sly, depth, b) {
    if (!entry.url) throw new RuntimeError('unresolved_link', `no link is published for "${entry.ref}"`);
    const { origin, base, name } = splitPeerUrl(entry.url);
    const key = `${base}${name}`;
    if ([...this.peerChain].includes(key)) throw new RuntimeError('cycle', `composition cycle: ${[...this.peerChain, key].join(' → ')}`);
    if (!this.originAllowed(origin)) { this.trace({ type: 'denied', origin }); throw new RuntimeError('denied_origin', `${origin} is not an allowed peer for this site`); }
    if (b.remote >= this.limits.maxRemoteCalls) throw new RuntimeError('over_budget', `remote call limit (${this.limits.maxRemoteCalls}) reached`);
    this.checkBudget(b, depth + 1);
    const purpose = `Load the "${name}" agent network from ${origin} and ask it: "${String(args.request || '').slice(0, 140)}"`;
    const approved = await this.consent.approveOrigin({ origin, purpose, network: name });
    this.trace({ type: 'consent', kind: 'origin', origin, approved: !!approved });
    if (!approved) return { status: 'cancelled', result: 'The user declined contact with this site.' };
    b.remote++;
    const manifest = await this.fetchJson(`${base}agent-manifest.json`, origin);
    const entryM = (manifest.networks || []).find((n) => n.name === name);
    if (!entryM) throw new RuntimeError('no_exact_match', `${origin} does not publish a network named "${name}"`);
    const defUrl = new URL(entryM.hocon, base).href;
    const defOrigin = new URL(defUrl).origin;
    if (defOrigin !== origin && !this.originAllowed(defOrigin)) throw new RuntimeError('denied_origin', `network definition is hosted on ${defOrigin}, which is not allowed`);
    if (defOrigin !== origin) {
      const ok2 = await this.consent.approveOrigin({ origin: defOrigin, purpose: `Fetch the network definition for "${name}"`, network: name });
      if (!ok2) return { status: 'cancelled', result: 'The user declined contact with this site.' };
    }
    const peerNet = await this.fetchJson(defUrl, defOrigin);
    // The peer runs here, in the caller's browser, with the caller's router and limits.
    // It gets no site actions from this page and only explicitly allowed private context.
    const peer = new AgentRuntime({
      network: peerNet, frontMan: entryM.front_man, siteOrigin: origin, router: this.router,
      actions: {}, links: {}, peerPolicy: { mode: 'closed', allowed: [], deny: [] }, consent: this.consent,
      fetch: this.fetch, limits: this.limits, trace: (e) => this.trace({ ...e, via: origin }),
      isPeer: true, peerChain: [...this.peerChain, key],
    });
    const down = filterSly(sly, allowFor(entry.caller, 'to_downstream'));
    this.trace({ type: 'peer', origin, network: name, sly_keys: Object.keys(down) });
    const answer = await peer.ask(String(args.request || ''), { sly: down, budget: b });
    return { status: 'succeeded', from: origin, result: answer };
  }

  async fetchJson(url, origin) {
    this.trace({ type: 'fetch', url, origin });
    // Public artifacts only: never send cookies or the router credential to a peer.
    const res = await this.fetch(url, { method: 'GET', credentials: 'omit', headers: { Accept: 'application/json' } });
    if (!res.ok) throw new RuntimeError('fetch_failed', `${url} returned HTTP ${res.status}`);
    return res.json();
  }
}

function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { const e = new Error('timed out'); e.code = 'timeout'; reject(e); }, ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
