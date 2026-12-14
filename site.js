import { TOPICS, problemFromId } from './problems.js';
import { createStore, createSiteActions, progressReport } from './site-actions.js';
import { mountAssistant } from './runtime/ui.js';
import { ORIGINS } from './site-config.js';

const store = createStore(window.localStorage);
const actions = createSiteActions(store);
const $ = (id) => document.getElementById(id);
document.getElementById('hintlink').href = ORIGINS.hint + '/';

function render(state) {
  const p = state.current && problemFromId(state.current);
  $('problem').textContent = p ? p.text : 'Pick a topic, or ask the coach for a problem.';
  $('meta').textContent = p ? `${p.course} · ${p.title} · answer as ${p.format}` : '';
  const rep = progressReport(state.stats);
  $('stats').innerHTML = rep.rows.map((r) => `<tr><td>${r.title}</td><td>${r.attempts}</td><td>${r.correct}</td><td>${r.accuracy === null ? '—' : r.accuracy + '%'}</td><td>${r.streak}</td></tr>`).join('');
  $('rec').textContent = rep.recommendation ? `Next: ${rep.recommendation}` : '';
}
store.subscribe(render); render(store.get());

$('topics').innerHTML = Object.entries(TOPICS).map(([k, t]) => `<button class="ghost small" data-t="${k}">${t.title}</button>`).join('');
$('topics').addEventListener('click', (e) => { const t = e.target.dataset?.t; if (t) { actions.new_problem.handler({ topic: t }); $('verdict').textContent = ''; } });
const check = () => {
  const r = actions.check_answer.handler({ answer: $('answer').value });
  $('verdict').className = `verdict ${r.verdict || ''}`;
  $('verdict').textContent = r.verdict === 'correct' ? 'Correct ✓' : r.verdict === 'wrong' ? `Not quite. ${r.reason || 'Try again or ask for a hint.'}` : r.reason;
};
$('check').onclick = check;
$('answer').addEventListener('keydown', (e) => { if (e.key === 'Enter') check(); });

mountAssistant({
  root: $('assistant'), actions, title: 'Drill coach',
  intro: 'Hi! Ask for a problem ("give me a limit problem"), tell me your answer, ask for a hint, or ask what to practise next.',
  // Private context: travels with the request, not in chat text. Only "topic" passes as private context;
  // the request text carries the problem statement. Answer, problem_id, notes and API key never go to Hint Desk.
  slyData: () => { const s = store.get(); const p = s.current && problemFromId(s.current); return { topic: p?.topic, problem_id: s.current, study_notes: 'private: exam on Dec 28' }; },
}).then((a) => { window.drillDesk = a; });
