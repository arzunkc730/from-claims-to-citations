'use strict';
// Full-article reading: fetch the top non-duplicate sources and keep the paragraphs that best match
// the claim, so the comparison step sees real article text instead of only a headline.
// Google News links are skipped because they are JavaScript redirects that cannot be read server-side.

const { fetchArticle } = require('./urlfetch');
const { tokenize } = require('./claims');

/** Pick up to `maxParas` paragraphs with the highest overlap with the claim's tokens (document order kept). */
function bestExcerpt(text, claim, { maxChars = 700, maxParas = 3 } = {}) {
  const paras = String(text || '').split('\n').map(p => p.trim()).filter(p => p.length >= 60);
  if (!paras.length) return String(text || '').slice(0, maxChars);
  const wanted = new Set(claim.tokens || []);
  const scored = paras.map((p, i) => {
    const toks = tokenize(p); const seen = new Set(); let hit = 0;
    for (const t of toks) if (wanted.has(t) && !seen.has(t)) { seen.add(t); hit++; }
    return { p, i, score: hit / Math.sqrt(toks.length || 1) };
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  let out = scored.slice(0, maxParas).sort((a, b) => a.i - b.i).map(s => s.p).join(' ');
  if (out.length > maxChars) out = out.slice(0, maxChars - 1) + '…';
  return out;
}

async function enrichEvidence(items, claim, { fetch: fetchFn = globalThis.fetch, max = 3, timeoutMs = 8000 } = {}) {
  const targets = items.filter(i => !i.duplicate_of && i.url && !/(^|\.)news\.google\.com$/i.test(safeHost(i.url))).slice(0, max);
  const results = await Promise.allSettled(targets.map(t => fetchArticle(t.url, { fetch: fetchFn, timeoutMs })));
  const byId = new Map(); const failed = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') byId.set(targets[i].id, bestExcerpt(r.value.text, claim));
    else failed.push({ id: targets[i].id, error: String(r.reason && r.reason.message || r.reason).slice(0, 120) });
  });
  const out = items.map(it => byId.has(it.id) ? { ...it, excerpt: byId.get(it.id), fullText: true } : it);
  return { items: out, read: byId.size, attempted: targets.length, failed };
}
function safeHost(u) { try { return new URL(u).hostname; } catch { return ''; } }

module.exports = { bestExcerpt, enrichEvidence };
