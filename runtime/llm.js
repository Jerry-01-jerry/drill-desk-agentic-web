// Inference routers. The agent graph never changes; only the router does.
//  - OpenAICompatRouter: any OpenAI-compatible Chat Completions endpoint that allows
//    browser CORS (OpenRouter, OpenAI, Otari, local Ollama/LiteLLM). Bring your own key.
//  - ScriptedRouter: zero-key offline demo. It is NOT a language model: it follows fixed
//    rules so visitors and judges can watch the full agent/tool/peer flow without a key.

export class OpenAICompatRouter {
  constructor({ baseUrl, model, apiKey, fetchImpl } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.model = model; this.apiKey = apiKey;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
    this.name = `${new URL(this.baseUrl).host} · ${model || 'default model'}`;
  }
  async chat({ model, messages, tools }) {
    if (!this.apiKey && !/^http:\/\/(127\.0\.0\.1|localhost)/.test(this.baseUrl)) {
      const e = new Error('No API key is set for this provider. Open "AI model settings" to add one, or switch to offline demo mode.'); e.code = 'setup'; throw e;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (/api\.anthropic\.com/.test(this.baseUrl)) headers['anthropic-dangerous-direct-browser-access'] = 'true';
    const body = { model: this.model || model, messages, temperature: 0.2 };
    if (tools?.length) { body.tools = tools; body.tool_choice = 'auto'; }
    const res = await this.fetch(`${this.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit' });
    if (!res.ok) {
      let detail = ''; try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
      const e = new Error(`The AI provider at ${new URL(this.baseUrl).host} answered HTTP ${res.status}. ${detail}`); e.code = 'provider'; throw e;
    }
    const data = await res.json();
    const msg = data.choices?.[0]?.message || {};
    return { content: msg.content ?? '', tool_calls: msg.tool_calls || [] };
  }
}

const NUM = String.raw`-?\d+(?:\/-?\d+|\.\d+)?`;
const TOPIC_WORDS = [
  ['determinant', /determinant|\bdet\b/i], ['system', /system|simultaneous|linear equation/i],
  ['integral', /integral|integrate|∫/i], ['derivative', /derivative|differentiat|f'/i], ['limit', /limit|\blim\b/i],
];
let callSeq = 0;
const call = (name, args) => ({ id: `call_${++callSeq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const has = (tools, n) => tools?.some((t) => t.function.name === n);

export class ScriptedRouter {
  constructor() { this.name = 'offline demo (scripted, no AI model)'; }
  async chat({ messages, tools, agent }) {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const ui = messages.lastIndexOf(lastUser);
    const results = messages.slice(ui + 1).filter((m) => m.role === 'tool').map((m) => { try { return JSON.parse(m.content); } catch { return {}; } });
    const calledNames = messages.slice(ui + 1).filter((m) => m.role === 'assistant').flatMap((m) => (m.tool_calls || []).map((c) => c.function.name));
    const text = String(lastUser?.content || '');
    const sys = messages[0]?.content || '';
    const topic = TOPIC_WORDS.find(([, re]) => re.test(text))?.[0];

    if (agent === 'hint_coach') {
      const key = topic || (text.match(/topic[:= ]+(\w+)/i) || [])[1];
      const line = sys.split('\n').find((l) => l.startsWith(`HINT ${key}:`));
      return { content: line ? line.replace(/^HINT \w+:\s*/, '') : 'I only have hints for limits, derivatives, integrals, determinants and 2×2 systems.' };
    }

    if (agent === 'topic_planner') {
      if (!results.length && has(tools, 'website_get_progress')) return { tool_calls: [call('website_get_progress', {})] };
      const p = results[0]?.result || {};
      return { content: p.recommendation ? `Recommendation: ${p.recommendation}` : 'No attempts yet — start with limits.' };
    }

    // drill_coach (front agent)
    if (results.length) return { content: summarize(calledNames, results) };
    if (/\bhint|stuck|help me with this/i.test(text)) {
      if (has(tools, 'website_get_board')) return { tool_calls: [call('website_get_board', {})] };
    }
    if (/reset/i.test(text) && has(tools, 'website_reset_progress')) return { tool_calls: [call('website_reset_progress', {})] };
    if (/progress|weak|what should|plan|next topic|recommend/i.test(text) && has(tools, 'topic_planner')) return { tool_calls: [call('topic_planner', { request: 'Which topic should this student practise next, and why?' })] };
    const m = [...text.matchAll(new RegExp(`(${NUM})(\\s*,\\s*${NUM})?`, 'g'))].pop();
    if (/answer|check|is it|i got|my result|=/i.test(text) && m) return { tool_calls: [call('website_check_answer', { answer: m[0].replace(/\s+/g, '') })] };
    if (topic || /new|another|give me|problem|practi[cs]e|drill/i.test(text)) return { tool_calls: [call('website_new_problem', topic ? { topic } : {})] };
    return { content: 'I can give you a practice problem (limits, derivatives, integrals, determinants, 2×2 systems), check your answer, ask Hint Desk for a hint, or suggest what to practise next. Try: "Give me a determinant problem".' };
  }
}

// Second pass of the hint flow: after reading the board, ask the peer.
ScriptedRouter.prototype.chat = (function wrap(orig) {
  return async function (args) {
    const { messages, tools, agent } = args;
    if (agent === 'drill_coach') {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      const after = messages.slice(messages.lastIndexOf(lastUser) + 1);
      const names = after.filter((m) => m.role === 'assistant').flatMap((m) => (m.tool_calls || []).map((c) => c.function.name));
      if (/\bhint|stuck|help me with this/i.test(lastUser?.content || '') && names.length === 1 && names[0] === 'website_get_board') {
        const board = JSON.parse(after.find((m) => m.role === 'tool').content).result || {};
        const peer = tools.find((t) => /hint/i.test(t.function.name) && !t.function.name.startsWith('website_'));
        if (board.current && peer) return { tool_calls: [call(peer.function.name, { request: `One hint, not the answer, for a ${board.current.topic} problem (topic: ${board.current.topic}): ${board.current.text}` })] };
      }
    }
    return orig.call(this, args);
  };
})(ScriptedRouter.prototype.chat);

function summarize(names, results) {
  const last = results[results.length - 1];
  const name = names[names.length - 1] || '';
  if (last.status === 'cancelled') return 'Okay — nothing was done.';
  if (last.status === 'error') return `That did not work: ${String(last.error).replace(/^Error from tool:\s*/, '')}`;
  const r = last.result;
  if (name === 'website_new_problem') return `New ${r.title} problem:\n\n${r.text}\n\nAnswer format: ${r.format}. Type your answer here or in the box.`;
  if (name === 'website_check_answer') {
    if (r.verdict === 'correct') return `Correct ✓ — checked by the site's exact arithmetic. Streak on ${r.topic}: ${r.streak}.`;
    if (r.verdict === 'unreadable') return r.reason;
    return `Not quite. ${r.reason || ''} Try again, or ask for a hint.`.trim();
  }
  if (name === 'website_reset_progress') return r.ok ? 'Progress reset.' : 'Nothing changed.';
  if (name === 'website_get_board') return r.current ? `Current problem: ${r.current.text}` : 'There is no current problem. Ask for one first.';
  if (typeof r === 'string') return last.from ? `Hint from ${last.from}: ${r}` : r;
  return JSON.stringify(r);
}
