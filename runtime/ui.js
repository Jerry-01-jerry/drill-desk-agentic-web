// Shared page UI for the runtime: chat panel, consent cards, write confirmation,
// AI model settings (BYOK) and an execution trace. No third-party scripts.
import { AgentRuntime } from './engine.js';
import { OpenAICompatRouter, ScriptedRouter } from './llm.js';

const PROFILE_KEY = 'oaw.byok.profile';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');

export function loadProfile() { try { return JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null'); } catch { return null; } }
export function saveProfile(p) { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); }
export function deleteProfile() { localStorage.removeItem(PROFILE_KEY); }

function modal(html) {
  const wrap = document.createElement('div');
  wrap.className = 'oaw-modal';
  wrap.innerHTML = `<div class="oaw-card" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(wrap);
  return wrap;
}

export function makeConsent() {
  const remembered = new Set(); // origin approvals scoped to this tab session
  return {
    approveOrigin({ origin, purpose }) {
      if (remembered.has(origin)) return Promise.resolve(true);
      return new Promise((resolve) => {
        const m = modal(`<h3>Contact another website?</h3>
          <p class="oaw-origin">${esc(origin)}</p><p>${esc(purpose)}</p>
          <p class="oaw-small">Its agents will run here in your browser with your current AI model. It receives the topic and the problem text only — never your answer, your study notes or your API key.</p>
          <div class="oaw-row"><button data-v="deny" class="ghost">Deny</button><button data-v="once">Allow once</button><button data-v="session">Allow for this visit</button></div>`);
        m.addEventListener('click', (e) => {
          const v = e.target.dataset?.v; if (!v) return;
          if (v === 'session') remembered.add(origin);
          m.remove(); resolve(v !== 'deny');
        });
      });
    },
    confirmWrite({ action, origin, args, description }) {
      return new Promise((resolve) => {
        const m = modal(`<h3>Confirm this change</h3><p>${esc(description)}</p>
          <p class="oaw-small">Action <code>${esc(action)}</code> on <b>${esc(origin)}</b><br>Arguments <code>${esc(JSON.stringify(args))}</code></p>
          <div class="oaw-row"><button data-v="no" class="ghost">Cancel</button><button data-v="yes" class="danger">Confirm</button></div>`);
        m.addEventListener('click', (e) => { const v = e.target.dataset?.v; if (!v) return; m.remove(); resolve(v === 'yes'); });
      });
    },
  };
}

export async function mountAssistant({ root, manifestUrl = './agent-manifest.json', actions = {}, slyData = () => ({}), title, intro }) {
  const manifest = await (await fetch(manifestUrl)).json();
  const entry = manifest.networks[0];
  const network = await (await fetch(new URL(entry.hocon, location.href))).json();
  let links = {};
  try { links = (await (await fetch('./links.json')).json()).networks?.[entry.name] || {}; } catch { /* optional */ }

  root.innerHTML = `
    <div class="oaw-head"><div><b>${esc(title || manifest.brand)}</b><div class="oaw-router" data-r></div></div>
      <div><button class="ghost small" data-trace>Trace</button> <button class="ghost small" data-settings>AI model settings</button></div></div>
    <div class="oaw-log" data-log aria-live="polite"></div>
    <div class="oaw-samples" data-samples></div>
    <form class="oaw-input" data-form><input data-q placeholder="Ask the coach…" autocomplete="off" maxlength="400"><button>Send</button></form>
    <pre class="oaw-trace" data-tr hidden></pre>`;
  const $ = (s) => root.querySelector(s);
  const log = $('[data-log]'), tr = $('[data-tr]');
  const add = (who, html) => { const d = document.createElement('div'); d.className = `oaw-msg ${who}`; d.innerHTML = html; log.appendChild(d); log.scrollTop = log.scrollHeight; return d; };
  const trace = (e) => { const line = `${new Date().toLocaleTimeString()} ${e.type}${e.via ? ` [peer ${e.via}]` : ''} ${JSON.stringify({ ...e, type: undefined, via: undefined })}`; tr.textContent += line + '\n'; };

  const consent = makeConsent();
  let rt;
  function build() {
    const p = loadProfile();
    const router = p?.apiKey || p?.local
      ? new OpenAICompatRouter({ baseUrl: p.baseUrl || manifest.llm_router.byok_router, model: p.model || network.llm_config?.model_name, apiKey: p.apiKey })
      : new ScriptedRouter();
    rt = new AgentRuntime({
      network, frontMan: entry.front_man, siteOrigin: location.origin, router, actions, links, consent, trace,
      peerPolicy: { mode: manifest.peer_policy?.mode || 'closed', allowed: manifest.allowed_peers || [], deny: manifest.peer_policy?.deny_origins || [] },
    });
    $('[data-r]').textContent = `Model: ${router.name}`;
    $('[data-r]').classList.toggle('demo', router instanceof ScriptedRouter);
  }
  build();
  if (intro) add('bot', md(intro));
  $('[data-samples]').innerHTML = (entry.sample_queries || []).slice(0, 4).map((q) => `<button class="chip" type="button">${esc(q)}</button>`).join('');
  $('[data-samples]').addEventListener('click', (e) => { if (e.target.classList.contains('chip')) { $('[data-q]').value = e.target.textContent; $('[data-form]').requestSubmit(); } });
  $('[data-trace]').onclick = () => { tr.hidden = !tr.hidden; };
  $('[data-settings]').onclick = () => openSettings(manifest, network, build);
  let busy = false;
  $('[data-form]').addEventListener('submit', async (e) => {
    e.preventDefault(); if (busy) return;
    const q = $('[data-q]').value.trim(); if (!q) return;
    $('[data-q]').value = ''; add('me', esc(q)); busy = true;
    const pending = add('bot pending', 'Thinking…');
    try { pending.innerHTML = md(await rt.ask(q, { sly: slyData() })); }
    catch (err) { pending.innerHTML = `<span class="err">${esc(err.message)}</span>`; }
    finally { pending.classList.remove('pending'); busy = false; }
  });
  return { ask: (q) => { $('[data-q]').value = q; $('[data-form]').requestSubmit(); } };
}

function openSettings(manifest, network, rebuild) {
  const p = loadProfile() || {};
  const m = modal(`<h3>AI model settings</h3>
    <p class="oaw-small">Bring your own key. It stays in this browser (localStorage) and is sent only to the provider URL below — never to partner sites. Leave the key empty to use the offline demo (scripted, not an AI model).</p>
    <label>Provider URL<input data-b value="${esc(p.baseUrl || manifest.llm_router.byok_router)}"></label>
    <label>Model<input data-m value="${esc(p.model || network.llm_config?.model_name || '')}"></label>
    <label>API key<input data-k type="password" value="${esc(p.apiKey || '')}" placeholder="sk-or-…"></label>
    <p class="oaw-small">Free option: an OpenRouter key works with the free model <code>google/gemma-4-31b-it:free</code>. Pick a model that supports tool calls.</p>
    <div class="oaw-row"><button data-v="del" class="ghost">Delete saved key</button><button data-v="cancel" class="ghost">Cancel</button><button data-v="save">Save</button></div>`);
  m.addEventListener('click', (e) => {
    const v = e.target.dataset?.v; if (!v) return;
    if (v === 'save') {
      const baseUrl = m.querySelector('[data-b]').value.trim();
      try { const u = new URL(baseUrl); if (u.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) throw new Error(); } catch { alert('Provider URL must be https (or localhost).'); return; }
      saveProfile({ baseUrl, model: m.querySelector('[data-m]').value.trim(), apiKey: m.querySelector('[data-k]').value.trim(), local: /^http:\/\/(localhost|127\.0\.0\.1)/.test(baseUrl) });
    }
    if (v === 'del') deleteProfile();
    m.remove(); if (v !== 'cancel') rebuild();
  });
}
