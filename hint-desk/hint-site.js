import { mountAssistant } from './runtime/ui.js';
document.getElementById('url').textContent = `${location.origin}/hint_desk`;
mountAssistant({ root: document.getElementById('assistant'), title: 'Hint coach', intro: 'Paste a problem and its topic; I give one hint, not the answer.' });
