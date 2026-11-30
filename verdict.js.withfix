'use strict';
// Claim-evidence comparison helpers and the verdict rules. The verdict is computed by pure functions
// over labelled evidence; the language model only supplies per-item labels, never the final verdict.

const { extractNumbers } = require('./claims');

const RELATIONS = ['supports', 'partial', 'contradicts', 'neutral', 'irrelevant'];
const VERDICTS = { SUPPORTED: 'Supported', PARTIAL: 'Partially Supported', CONTRADICTED: 'Contradicted', INSUFFICIENT: 'Insufficient Evidence' };
const MAX_REASON = 300, MAX_NOTE = 600;

const clip = (s, n) => { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

/** "www.Reuters.com" and "reuters.com" are the same publisher. */
function publisherKey(item) {
  let p = String(item.publisher || '').trim().toLowerCase().replace(/^www\./, '').replace(/\s+/g, ' ');
  if (!p) { try { p = new URL(item.canonicalUrl || item.url).hostname.replace(/^www\./, ''); } catch { p = String(item.id || '?'); } }
  return p;
}

/** Strip code fences / prose around a JSON payload and parse it. Returns null if it cannot be parsed. */
function cleanJson(text) {
  if (text == null) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const a = s.search(/[\[{]/), b = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* ignore */ } }
  return null;
}

/** Validate model output: unknown labels and out-of-range indexes are rejected, never trusted. */
/** If the model's JSON was cut off (long answers), recover every complete {"index":..,"relation":..} object it did write. */
function salvageLabels(text) {
  const found = [];
  for (const m of String(text || '').matchAll(/\{[^{}]*"index"\s*:\s*\d+[^{}]*\}/g)) { try { found.push(JSON.parse(m[0])); } catch { /* skip */ } }
  return found.length ? { labels: found } : null;
}

function validateLabels(payload, itemCount) {
  const list = Array.isArray(payload) ? payload : payload && Array.isArray(payload.labels) ? payload.labels : null;
  if (!list) return { ok: false, labels: [], rejected: 0 };
  const labels = [];
  let rejected = 0;
  for (const l of list) {
    const idx = l && Number.isInteger(l.index) ? l.index : NaN;
    const rel = l && typeof l.relation === 'string' ? l.relation.toLowerCase().trim() : '';
    if (!(idx >= 0 && idx < itemCount) || !RELATIONS.includes(rel)) { rejected++; continue; }
    labels.push({ index: idx, relation: rel, reason: clip(l.reason, MAX_REASON), basis: l.basis ? String(l.basis) : undefined });
  }
  return { ok: true, labels, rejected };
}

/** Numbers that must agree between claim and evidence (e.g. earthquake magnitude). */
function numericMismatch(claim, item) {
  const text = `${item.title || ''} ${item.snippet || ''}`;
  const evMag = extractNumbers(text).filter(n => n.unit === 'magnitude');
  for (const cn of (claim.numbers || []).filter(n => n.unit === 'magnitude')) {
    if (evMag.length && !evMag.some(e => Math.abs(e.value - cn.value) < 0.05)) return true;
  }
  return false;
}

/**
 * Attach labels to evidence. Items without a valid label default to "irrelevant".
 * Guards: a numeric mismatch can never support; negation scoped to a sub-proposition can never
 * contradict the whole claim.
 */
function applyStances(items, labels, claim, method = 'llm') {
  const byIdx = new Map(labels.map(l => [l.index, l]));
  return items.map((it, i) => {
    const l = byIdx.get(i);
    let relation = l ? l.relation : 'irrelevant';
    let reason = l ? l.reason : 'No valid comparison label was returned for this item.';
    if (claim && relation === 'supports' && numericMismatch(claim, it)) { relation = 'partial'; reason = clip('Numbers differ from the claim. ' + reason, MAX_REASON); }
    if (relation === 'contradicts' && l && (l.basis === 'scoped_negation' || (claim && claim.negation && claim.negation.scoped && l.basis === 'negation'))) {
      relation = 'partial'; reason = clip('Contradiction applies only to part of the claim. ' + reason, MAX_REASON);
    }
    return { ...it, relation, reason, stanceMethod: method };
  });
}

/**
 * The verdict rules. `items` carry `relation` and `duplicate_of`. Duplicates never count as independent.
 * `stanceMethod` is 'llm' | 'unavailable' | 'comparison_failed' (+ optional `note`).
 */
function computeVerdict(items, { stanceMethod = 'llm', note = '', minPublishers = 2 } = {}) {
  const result = (verdict, summary, extra = {}) => ({
    verdict, summary: clip(summary, 600),
    note: clip(extra.note || '', MAX_NOTE),
    counts: extra.counts || {}, publishers: extra.publishers || {},
  });
  if (stanceMethod === 'unavailable' || stanceMethod === 'comparison_failed') {
    const why = stanceMethod === 'unavailable' ? 'No comparison service is configured, so the retrieved evidence was not assessed.' : 'The comparison step failed, so the retrieved evidence was not assessed.';
    return result(VERDICTS.INSUFFICIENT, 'Insufficient Evidence: automated comparison was not available. This is an operational limitation, not a finding about the claim.', { note: note || why });
  }
  const usable = items.filter(i => !i.duplicate_of);
  const pubs = rel => new Set(usable.filter(i => i.relation === rel).map(publisherKey));
  const sup = pubs('supports'), par = pubs('partial'), con = pubs('contradicts');
  const fc = rel => usable.some(i => i.isFactCheck && i.relation === rel);
  const counts = { supports: sup.size, partial: par.size, contradicts: con.size, neutral: usable.filter(i => i.relation === 'neutral').length, irrelevant: usable.filter(i => i.relation === 'irrelevant').length, duplicates: items.length - usable.length };
  const publishers = { supports: [...sup], partial: [...par], contradicts: [...con] };
  const x = { counts, publishers };

  const anySupport = sup.size + par.size > 0;
  const anyContra = con.size > 0;


// A clear contradiction is not cancelled by 'partial' labels: if no source fully
  // supports the claim, enough independent sources contradict it, and contradictions
  // outnumber partial matches, the claim is Contradicted.
  if (sup.size === 0 && !fc('supports') && con.size >= minPublishers && con.size > par.size) {
    return result(VERDICTS.CONTRADICTED, `Contradicted by ${con.size} independent sources; no source fully supports the claim.`, x);
  }

  if (anySupport && anyContra) {
    return result(VERDICTS.INSUFFICIENT, 'Insufficient Evidence: the retrieved sources disagree and the conflict is not resolved.', x);
  }
  if (anyContra) {
    if (fc('contradicts') || con.size >= minPublishers) return result(VERDICTS.CONTRADICTED, `Contradicted by ${con.size} independent source${con.size > 1 ? 's' : ''}${fc('contradicts') ? ' including a fact-check' : ''}.`, x);
    return result(VERDICTS.INSUFFICIENT, 'Insufficient Evidence: only one outlet contradicts the claim and no fact-check confirms it.', x);
  }
  if (fc('supports') || sup.size >= minPublishers) {
    return result(VERDICTS.SUPPORTED, `Supported by ${sup.size} independent source${sup.size > 1 ? 's' : ''}${fc('supports') ? ' including a fact-check' : ''}.`, x);
  }
  if (par.size >= 1 && sup.size + par.size >= minPublishers) {
    return result(VERDICTS.PARTIAL, 'Partially Supported: independent sources confirm the core of the claim but differ on details.', x);
  }
  if (sup.size === 1 || par.size === 1) {
    return result(VERDICTS.INSUFFICIENT, 'Insufficient Evidence: only one outlet supports the claim, and one outlet is never enough.', x);
  }
  return result(VERDICTS.INSUFFICIENT, usable.length ? 'Insufficient Evidence: the retrieved items are related to the topic but none confirms or refutes the claim.' : 'Insufficient Evidence: no evidence was found.', x);
}

module.exports = { salvageLabels, RELATIONS, VERDICTS, MAX_REASON, MAX_NOTE, publisherKey, cleanJson, validateLabels, applyStances, computeVerdict, numericMismatch, clip };