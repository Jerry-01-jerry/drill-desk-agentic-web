// Site-owned actions registered with the runtime. Each has a name, purpose,
// JSON Schema, effect class and handler. Handlers run on this origin only.
//   effect "read"       – no change
//   effect "reversible" – changes page state the visitor can redo (new problem, record attempt)
//   effect "write"      – destructive; the RUNTIME (not the model) asks the visitor first
import { TOPICS, makeProblem, problemFromId, checkAnswer } from './problems.js';

export function createStore(storage) {
  const KEY = 'drilldesk.v1';
  const blank = () => ({ current: null, stats: {} });
  let state;
  try { state = JSON.parse(storage?.getItem(KEY) || 'null') || blank(); } catch { state = blank(); }
  const listeners = new Set();
  return {
    get: () => state,
    set(next) { state = next; try { storage?.setItem(KEY, JSON.stringify(state)); } catch { /* ignore */ } listeners.forEach((f) => f(state)); },
    subscribe(f) { listeners.add(f); return () => listeners.delete(f); },
  };
}

const publicProblem = (p) => p && ({ problem_id: p.id, topic: p.topic, title: p.title, course: p.course, text: p.text, format: p.format });

export function progressReport(stats) {
  const rows = Object.keys(TOPICS).map((t) => {
    const s = stats[t] || { attempts: 0, correct: 0, streak: 0 };
    return { topic: t, title: TOPICS[t].title, attempts: s.attempts, correct: s.correct, accuracy: s.attempts ? Math.round((100 * s.correct) / s.attempts) : null, streak: s.streak };
  });
  const untried = rows.find((r) => r.attempts === 0);
  const weakest = rows.filter((r) => r.attempts > 0).sort((a, b) => a.accuracy - b.accuracy || a.attempts - b.attempts)[0];
  let recommendation;
  if (weakest && weakest.accuracy < 70) recommendation = `${weakest.title} — accuracy ${weakest.accuracy}% over ${weakest.attempts} attempts, the lowest so far.`;
  else if (untried) recommendation = `${untried.title} — not practised yet.`;
  else if (weakest) recommendation = `${weakest.title} — lowest accuracy (${weakest.accuracy}%), keep the streak going.`;
  return { rows, recommendation };
}

export function createSiteActions(store, { seed = () => Math.floor(Math.random() * 1e9) } = {}) {
  const topicEnum = Object.keys(TOPICS);
  return {
    get_board: {
      description: 'Read the problem currently on the page (statement and answer format, never the answer) and the topics available.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, effect: 'read',
      handler: () => ({ current: publicProblem(store.get().current && problemFromId(store.get().current)), topics: topicEnum.map((t) => ({ topic: t, title: TOPICS[t].title, course: TOPICS[t].course })) }),
    },
    new_problem: {
      description: 'Put a new practice problem on the page. Optional topic: limit, derivative, integral, determinant or system. Returns the statement and answer format, never the answer.',
      parameters: { type: 'object', properties: { topic: { type: 'string', enum: topicEnum } }, additionalProperties: false }, effect: 'reversible',
      handler: ({ topic }) => {
        const t = topic || topicEnum[Math.floor(Math.random() * topicEnum.length)];
        const p = makeProblem(t, seed());
        store.set({ ...store.get(), current: p.id });
        return publicProblem(p);
      },
    },
    check_answer: {
      description: "Check the visitor's answer to the current problem with the site's exact arithmetic and record the attempt. Returns verdict correct, wrong or unreadable. Never reveals the answer.",
      parameters: { type: 'object', properties: { answer: { type: 'string', maxLength: 60 } }, required: ['answer'], additionalProperties: false }, effect: 'reversible',
      handler: ({ answer }) => {
        const st = store.get();
        const p = st.current && problemFromId(st.current);
        if (!p) return { ok: false, reason: 'There is no problem on the page yet.' };
        const v = checkAnswer(p, answer);
        if (v.verdict === 'unreadable') return { ok: false, verdict: 'unreadable', reason: v.reason };
        const s = { attempts: 0, correct: 0, streak: 0, ...(st.stats[p.topic] || {}) };
        s.attempts++; if (v.verdict === 'correct') { s.correct++; s.streak++; } else s.streak = 0;
        store.set({ ...st, stats: { ...st.stats, [p.topic]: s } });
        return { ok: true, verdict: v.verdict, reason: v.reason, topic: p.topic, streak: s.streak, attempts: s.attempts };
      },
    },
    get_progress: {
      description: 'Read practice statistics per topic (attempts, correct, accuracy, streak) and a rule-based recommendation of what to practise next.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, effect: 'read',
      handler: () => progressReport(store.get().stats),
    },
    reset_progress: {
      description: 'Erase all practice statistics on this device. Destructive: the visitor must confirm.',
      parameters: { type: 'object', properties: {}, additionalProperties: false }, effect: 'write',
      handler: () => { store.set({ current: store.get().current, stats: {} }); return { ok: true }; },
    },
  };
}
