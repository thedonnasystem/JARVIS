'use strict';
// Donna's memory search: BM25 ranking with light stemming, so "dentist", "dentists" and "dental" find the same notes and a
// rare word ("Kanata") counts more than a common one ("business"). Pinned rules always come first; newer notes win ties.
const STOP = new Set('the and for with that this from your you are was were have has had not but all any can will just into out about them they their there what when where which who why how our its it\'s also than then too very more most some such only own same so off over under again once here each few both other being been does did doing would could should'.split(' '));

function stem(w) {
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
  else if (w.length > 4 && w.endsWith('es') && !w.endsWith('ses')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith('al')) w = w.slice(0, -2);
  if (w.length > 5 && w.endsWith('ly')) w = w.slice(0, -2);
  if (w.length > 6 && w.endsWith('ist')) w = w.slice(0, -3);
  return w;
}
function tokens(text) { return (String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(w => !STOP.has(w)).map(stem); }

// rows: [{text, kind, pinned, created_at}] -> best `limit` rows for `query`
function rank(rows, query, limit = 25) {
  const q = [...new Set(tokens(query))];
  const docs = rows.map(r => ({ r, t: tokens(r.text + ' ' + (r.topic || '')) }));
  const N = docs.length || 1, avg = docs.reduce((s, d) => s + d.t.length, 0) / N || 1;
  const df = {}; for (const d of docs) for (const w of new Set(d.t)) df[w] = (df[w] || 0) + 1;
  const k1 = 1.2, b = 0.75;
  const scored = docs.map(d => {
    let s = 0;
    if (q.length) {
      const tf = {}; for (const w of d.t) tf[w] = (tf[w] || 0) + 1;
      for (const w of q) { if (!tf[w]) continue; const idf = Math.log(1 + (N - df[w] + 0.5) / (df[w] + 0.5)); s += idf * (tf[w] * (k1 + 1)) / (tf[w] + k1 * (1 - b + b * d.t.length / avg)); }
    }
    const kind = d.r.kind === 'rule' ? 0.6 : d.r.kind === 'lesson' ? 0.4 : d.r.kind === 'summary' ? 0.3 : 0.1;
    return { r: d.r, s: (d.r.pinned ? 1000 : 0) + s * 3 + kind };
  });
  return scored.sort((a, b) => b.s - a.s || String(b.r.created_at || '').localeCompare(String(a.r.created_at || ''))).slice(0, limit).map(x => x.r);
}
module.exports = { rank, tokens, stem };
