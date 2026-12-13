// Drill Desk problem bank: seeded generators + exact checkers.
// Answers are computed by code, never by the model. The answer key stays in
// site memory (private context) and is never placed in a prompt.

export function gcd(a, b) { a = Math.abs(a); b = Math.abs(b); while (b) { [a, b] = [b, a % b]; } return a || 1; }

export class Frac {
  constructor(n, d = 1) {
    if (!Number.isInteger(n) || !Number.isInteger(d) || d === 0) throw new Error('bad fraction');
    if (d < 0) { n = -n; d = -d; }
    const g = gcd(n, d); this.n = n / g; this.d = d / g;
  }
  add(o) { return new Frac(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o) { return new Frac(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o) { return new Frac(this.n * o.n, this.d * o.d); }
  div(o) { return new Frac(this.n * o.d, this.d * o.n); }
  eq(o) { return this.n === o.n && this.d === o.d; }
  toString() { return this.d === 1 ? String(this.n) : `${this.n}/${this.d}`; }
}

// Parse a student answer: integer, fraction "a/b", decimal, or a tuple "(x, y)".
export function parseAnswer(text) {
  const s = String(text ?? '').trim().replace(/\s+/g, '').replace(/^\((.*)\)$/, '$1');
  if (!s) return null;
  const parts = s.split(/[,;]/);
  const out = [];
  for (const p of parts) {
    let m;
    if ((m = p.match(/^([+-]?\d+)\/([+-]?\d+)$/))) {
      if (Number(m[2]) === 0) return null;
      out.push(new Frac(Number(m[1]), Number(m[2])));
    } else if ((m = p.match(/^([+-]?)(\d+)(?:\.(\d+))?$/))) {
      const frac = m[3] || '';
      if (frac.length > 9) return null;
      const d = 10 ** frac.length;
      const n = Number(m[2]) * d + (frac ? Number(frac) : 0);
      out.push(new Frac(m[1] === '-' ? -n : n, d));
    } else return null;
  }
  return out;
}

// Small deterministic PRNG so a problem id always maps to the same problem.
export function rng(seed) {
  let x = (seed >>> 0) || 1;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}
const pick = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));
const nz = (r, lo, hi) => { let v = 0; while (v === 0) v = pick(r, lo, hi); return v; };
const sgn = (v) => (v < 0 ? `- ${-v}` : `+ ${v}`);

function polyText(coeffs) { // coeffs[i] for x^i, highest first in text
  const terms = [];
  for (let i = coeffs.length - 1; i >= 0; i--) {
    const c = coeffs[i]; if (c === 0) continue;
    const mag = Math.abs(c); const pow = i === 0 ? '' : i === 1 ? 'x' : `x^${i}`;
    const body = (mag === 1 && i > 0) ? pow : `${mag}${pow}`;
    terms.push({ neg: c < 0, body });
  }
  if (!terms.length) return '0';
  return terms.map((t, k) => (k === 0 ? (t.neg ? '-' : '') + t.body : (t.neg ? ' - ' : ' + ') + t.body)).join('');
}

export const TOPICS = {
  limit: {
    title: 'Limits (0/0 form)', course: 'Calculus',
    make(r) {
      const a = nz(r, -5, 5), b = nz(r, -6, 6), c = nz(r, 1, 4), e = nz(r, -6, 6);
      // lim_{x->a} (x-a)(x+b) / ((x-a)(c x + e)) = (a+b)/(c a + e), require denominator != 0
      if (c * a + e === 0) return null;
      const num = [ -a * b, b - a, 1 ];            // (x-a)(x+b)
      const den = [ -a * e, e - c * a, c ];        // (x-a)(cx+e)
      return {
        text: `Evaluate lim(x→${a}) [ ${polyText(num)} ] / [ ${polyText(den)} ]`,
        answer: [new Frac(a + b, c * a + e)], format: 'a number or fraction, e.g. 3/4',
      };
    },
  },
  derivative: {
    title: 'Derivative at a point', course: 'Calculus',
    make(r) {
      const co = [pick(r, -9, 9), pick(r, -9, 9), pick(r, -6, 6), nz(r, -4, 4)];
      const x0 = pick(r, -3, 3);
      const val = co[1] + 2 * co[2] * x0 + 3 * co[3] * x0 * x0;
      return { text: `f(x) = ${polyText(co)}. Find f'(${x0}).`, answer: [new Frac(val)], format: 'an integer' };
    },
  },
  integral: {
    title: 'Definite integral of a polynomial', course: 'Calculus',
    make(r) {
      const co = [pick(r, -6, 6), pick(r, -6, 6), nz(r, -4, 4)];
      const a = pick(r, -2, 1), b = a + pick(r, 1, 3);
      const F = (x) => new Frac(co[0] * x).add(new Frac(co[1] * x * x, 2)).add(new Frac(co[2] * x * x * x, 3));
      return { text: `Compute ∫ from ${a} to ${b} of (${polyText(co)}) dx.`, answer: [F(b).sub(F(a))], format: 'a number or fraction' };
    },
  },
  determinant: {
    title: '3×3 determinant', course: 'Linear algebra',
    make(r) {
      const m = Array.from({ length: 3 }, () => Array.from({ length: 3 }, () => pick(r, -5, 5)));
      const d = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      return { text: `det [ ${m.map((row) => row.join('  ')).join(' ; ')} ] = ?`, answer: [new Frac(d)], format: 'an integer' };
    },
  },
  system: {
    title: '2×2 linear system', course: 'Linear algebra',
    make(r) {
      const a = nz(r, -6, 6), b = pick(r, -6, 6), c = pick(r, -6, 6), d = nz(r, -6, 6);
      const det = a * d - b * c; if (det === 0) return null;
      const e = pick(r, -9, 9), f = pick(r, -9, 9);
      const x = new Frac(e * d - b * f, det), y = new Frac(a * f - e * c, det);
      return {
        text: `Solve: ${a}x ${sgn(b)}y = ${e} and ${c}x ${sgn(d)}y = ${f}. Give (x, y).`,
        answer: [x, y], format: 'two values "x, y", fractions allowed',
      };
    },
  },
};

export function makeProblem(topic, seed) {
  const t = TOPICS[topic];
  if (!t) throw new Error(`unknown topic "${topic}"`);
  for (let k = 0; k < 50; k++) {
    const p = t.make(rng(seed + k * 7919));
    if (p) return { id: `${topic}-${seed + k * 7919}`, topic, title: t.title, course: t.course, ...p };
  }
  throw new Error('could not generate problem');
}

export function problemFromId(id) {
  const m = String(id).match(/^([a-z]+)-(\d+)$/);
  if (!m || !TOPICS[m[1]]) return null;
  const t = TOPICS[m[1]]; const p = t.make(rng(Number(m[2])));
  return p ? { id, topic: m[1], title: t.title, course: t.course, ...p } : null;
}

export function checkAnswer(problem, text) {
  const got = parseAnswer(text);
  if (!got) return { ok: false, verdict: 'unreadable', reason: `Could not read "${text}". Expected ${problem.format}.` };
  if (got.length !== problem.answer.length) return { ok: true, verdict: 'wrong', reason: `Expected ${problem.answer.length} value(s), got ${got.length}.` };
  const correct = got.every((g, i) => g.eq(problem.answer[i]));
  return { ok: true, verdict: correct ? 'correct' : 'wrong' };
}
