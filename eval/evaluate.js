#!/usr/bin/env node
'use strict';
// Evaluation toolkit: runs a hand-labelled claim list through the full pipeline, an LLM-only baseline and
// two rule ablations, and writes report.md / results.json / results.csv.
//
//   node eval/evaluate.js eval/claims.csv [--limit N] [--refresh] [--delay ms] [--no-baseline] [--out dir]
//
// Retrieval, article text and model answers are cached in eval/.cache so a re-run is free and every
// system is scored on exactly the same evidence.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { extractClaim } = require('../claims');
const { retrieveEvidence } = require('../evidence');
const { enrichEvidence } = require('../enrich');
const { applyStances, computeVerdict, cleanJson } = require('../verdict');
const { compareClaimToEvidence, callLLM, selectProvider, loadEnv } = require('../llm');
const { LABELS, parseCsv, toCsv, normalizeLabel, summarize } = require('./metrics');

const BASELINE_SYSTEM = 'You are a fact-checking assistant. Classify the claim using only your own knowledge. ' +
  'Return ONLY JSON: {"label":"Supported|Partially Supported|Contradicted|Insufficient Evidence"}. ' +
  'Use Insufficient Evidence when you cannot be confident.';

const SYSTEMS = [
  ['full', 'Full system (evidence, full-article reading, 2-publisher rule, de-duplication)'],
  ['snippets_only', 'Ablation: headlines and snippets only (no article reading)'],
  ['no_dedupe', 'Ablation: no de-duplication (syndicated copies count as independent sources)'],
  ['single_source', 'Ablation: one publisher is enough (no 2-publisher rule)'],
  ['baseline', 'Baseline: LLM only, no retrieved evidence'],
];

const keyOf = text => crypto.createHash('sha1').update(String(text).trim().toLowerCase()).digest('hex').slice(0, 16);
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

function loadClaims(csvText) {
  const rows = parseCsv(csvText); const out = []; const bad = [];
  rows.forEach((r, i) => {
    const claim = r.claim || r.text || ''; const truth = normalizeLabel(r.label || r.truth);
    if (!claim || !truth) bad.push(i + 2); else out.push({ id: r.id || String(out.length + 1), claim, truth, notes: r.notes || '' });
  });
  return { claims: out, bad };
}

/** Evidence stages that are shared by every system. Cached on disk. */
async function gather(row, deps, cache) {
  if (cache.items) return cache;
  const claim = extractClaim(row.claim, { now: deps.now ? deps.now() : new Date() });
  const retrieval = await deps.retrieve(claim, { fetch: deps.fetch });
  const enriched = await deps.enrich(retrieval.items, claim, { fetch: deps.fetch });
  cache.items = enriched.items; cache.errors = retrieval.errors || []; cache.read = enriched.read;
  return cache;
}

async function compareCached(name, claim, items, deps, cache) {
  if (cache[name]) return cache[name];
  const r = await deps.compare(claim, items, { fetch: deps.fetch, env: deps.env, sleep: deps.sleep });
  cache[name] = { method: r.method, labels: r.labels || [], note: r.note || '' };
  return cache[name];
}

function verdictFrom(items, cmp, claim, opts = {}) {
  if (cmp.method !== 'llm') return 'Insufficient Evidence'; // an unassessed run abstains, it is never silently scored as a guess
  const staged = applyStances(items, cmp.labels, claim);
  return computeVerdict(staged, { stanceMethod: 'llm', ...opts }).verdict;
}

/** No-dedupe ablation: a duplicate inherits the stance of the item it copies but counts as its own publisher. */
function undedupe(items, cmp, claim) {
  const staged = applyStances(items, cmp.labels, claim);
  const byId = new Map(staged.map(i => [i.id, i]));
  return staged.map(i => i.duplicate_of && byId.get(i.duplicate_of) ? { ...i, relation: byId.get(i.duplicate_of).relation, duplicate_of: null } : i);
}

async function evaluateOne(row, deps, cache, { baseline = true } = {}) {
  const claim = extractClaim(row.claim, { now: deps.now ? deps.now() : new Date() });
  await gather(row, deps, cache);
  const items = cache.items;
  const full = await compareCached('full', claim, items, deps, cache);
  const preds = { full: verdictFrom(items, full, claim) };
  const bare = items.map(({ excerpt, fullText, ...rest }) => rest);
  const snip = cache.read ? await compareCached('snippets', claim, bare, deps, cache) : full; // nothing was read, so identical
  preds.snippets_only = verdictFrom(bare, snip, claim);
  preds.single_source = verdictFrom(items, full, claim, { minPublishers: 1 });
  preds.no_dedupe = full.method === 'llm' ? computeVerdict(undedupe(items, full, claim), { stanceMethod: 'llm' }).verdict : 'Insufficient Evidence';
  if (baseline) {
    if (!cache.baseline) {
      try {
        const { text } = await deps.llm({ system: BASELINE_SYSTEM, user: `Claim: ${row.claim}`, kind: 'text' }, { fetch: deps.fetch, env: deps.env, sleep: deps.sleep });
        cache.baseline = { label: normalizeLabel((cleanJson(text) || {}).label) || 'Insufficient Evidence' };
      } catch (e) { cache.baseline = { label: 'Insufficient Evidence', error: String(e.message).slice(0, 120) }; }
    }
    preds.baseline = cache.baseline.label;
  }
  return { preds, evidenceCount: items.filter(i => !i.duplicate_of).length, publishers: new Set(items.filter(i => !i.duplicate_of).map(i => i.publisher)).size, read: cache.read || 0, method: full.method, errors: cache.errors || [] };
}

async function runEvaluation(rows, opts = {}) {
  const deps = { fetch: opts.fetch || globalThis.fetch, env: opts.env || process.env, sleep: opts.sleep, now: opts.now,
    retrieve: opts.retrieve || retrieveEvidence, enrich: opts.enrich || enrichEvidence, compare: opts.compare || compareClaimToEvidence, llm: opts.llm || callLLM };
  const cacheDir = opts.cacheDir; if (cacheDir) fs.mkdirSync(cacheDir, { recursive: true });
  const delay = opts.delay || 0; const log = opts.log || (() => {});
  const results = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]; const file = cacheDir ? path.join(cacheDir, keyOf(row.claim) + '.json') : null;
    let cache = {}; let fresh = true;
    if (file && !opts.refresh && fs.existsSync(file)) { try { cache = JSON.parse(fs.readFileSync(file, 'utf8')); fresh = !cache.items; } catch { cache = {}; } }
    const needsNetwork = fresh || (opts.baseline !== false && !cache.baseline);
    let r;
    try { r = await evaluateOne(row, deps, cache, { baseline: opts.baseline !== false }); }
    catch (e) { log(`  ! ${row.id}: ${e.message}`); r = { preds: {}, error: e.message }; }
    if (file && cache.items) fs.writeFileSync(file, JSON.stringify(cache));
    results.push({ ...row, ...r });
    log(`[${i + 1}/${rows.length}] ${row.truth} -> ${r.preds.full || 'error'} | ${row.claim.slice(0, 70)}`);
    if (delay && needsNetwork && i < rows.length - 1) await sleepMs(delay);
  }
  const scored = results.filter(r => r.preds.full);
  const metrics = {};
  for (const [name] of SYSTEMS) {
    const pairs = scored.filter(r => r.preds[name]).map(r => ({ truth: r.truth, pred: r.preds[name] }));
    if (pairs.length) metrics[name] = summarize(pairs);
  }
  return { results, metrics, skipped: results.length - scored.length };
}

const pct = x => (100 * x).toFixed(1) + '%';
// Macro averages: use the value from summarize() if present, otherwise average the per-class scores.
const macro = (m, k) => { const key = 'macro' + k[0].toUpperCase() + k.slice(1); return typeof m[key] === 'number' ? m[key] : LABELS.reduce((s, l) => s + ((m.perClass[l] && m.perClass[l][k]) || 0), 0) / LABELS.length; };
function report({ results, metrics, skipped }, meta = {}) {
  const L = [];
  L.push('# Evaluation report', '');
  L.push(`Claims scored: **${results.length - skipped}** of ${results.length}. Run on ${meta.date || new Date().toISOString().slice(0, 10)}${meta.provider ? ` with ${meta.provider}` : ''}.`);
  if (skipped) L.push(`${skipped} claim(s) failed to run and are excluded (see results.json).`);
  L.push('', 'Ground-truth labels were assigned by the authors from publicly available evidence. All systems are scored on identical retrieved evidence (cached), so differences come from the method, not from changes in the news cycle.', '');
  L.push('## Overall comparison', '', '| System | Accuracy | 95% CI | Macro-P | Macro-R | Macro-F1 | False-support rate | Abstains | Precision when it decides |', '|---|---|---|---|---|---|---|---|---|');
  for (const [name, desc] of SYSTEMS) { const m = metrics[name]; if (!m) continue; L.push(`| ${desc} | ${pct(m.accuracy)} | ${pct(m.accuracyCI.low)}–${pct(m.accuracyCI.high)} | ${macro(m, 'precision').toFixed(3)} | ${macro(m, 'recall').toFixed(3)} | ${macro(m, 'f1').toFixed(3)} | ${m.falseSupport}/${m.perClass.Contradicted.support} (${pct(m.falseSupportRate)}) | ${pct(m.abstentionRate)} | ${pct(m.precisionWhenDecisive)} |`); }
  L.push('', '*False-support rate*: claims labelled Contradicted that the system called Supported (the most harmful error). *Abstains*: share of claims answered Insufficient Evidence.', '');
  const f = metrics.full;
  if (f) {
    L.push('## Full system: per-class results', '', '| Class | Precision | Recall | F1 | Claims |', '|---|---|---|---|---|');
    for (const l of LABELS) L.push(`| ${l} | ${pct(f.perClass[l].precision)} | ${pct(f.perClass[l].recall)} | ${f.perClass[l].f1.toFixed(3)} | ${f.perClass[l].support} |`);
    L.push('', '## Full system: confusion matrix (rows = true label, columns = predicted)', '', '| True \\ Predicted | ' + LABELS.join(' | ') + ' |', '|---|' + LABELS.map(() => '---').join('|') + '|');
    for (const t of LABELS) L.push(`| ${t} | ${LABELS.map(p => f.matrix[t][p]).join(' | ')} |`);
    L.push('');
  }
  const wrong = results.filter(r => r.preds.full && r.preds.full !== r.truth);
  if (wrong.length) {
    L.push('## Full system: errors to analyse', '', '| # | Claim | True | Predicted | Publishers found |', '|---|---|---|---|---|');
    for (const r of wrong) L.push(`| ${r.id} | ${r.claim.replace(/\|/g, '/')} | ${r.truth} | ${r.preds.full} | ${r.publishers} |`);
    L.push('');
  }
  L.push('## How to read this', '', '- Report the sample size and confidence interval next to every accuracy figure; with fewer than about 100 claims the interval is wide.', '- A high abstention rate with a low false-support rate is the intended behaviour of an evidence-first system: it prefers to say "Insufficient Evidence" over guessing.', '- The baseline cannot cite anything, so even where its accuracy is similar it is not auditable.', '');
  return L.join('\n');
}

async function main(argv) {
  const args = argv.slice(2); const file = args.find(a => !a.startsWith('--'));
  const flag = n => args.includes('--' + n); const val = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
  if (!file) { console.error('Usage: node eval/evaluate.js eval/claims.csv [--limit N] [--refresh] [--delay ms] [--no-baseline] [--out dir]'); process.exit(2); }
  loadEnv(path.join(__dirname, '..', '.env'));
  const sel = selectProvider(process.env);
  if (sel.status !== 'ok') { console.error('No working LLM key: ' + (sel.reason || sel.status) + '. Add one to .env first.'); process.exit(2); }
  if (!fs.existsSync(file)) { console.error(`Cannot find ${file}.\nCreate it first:  cp eval/claims.template.csv eval/claims.csv\nthen replace the example rows with your own labelled claims (columns: claim,label). See eval/README.md.`); process.exit(2); }
  const { claims, bad } = loadClaims(fs.readFileSync(file, 'utf8'));
  if (claims.some(c => /^REPLACE ME/i.test(c.claim))) { console.error('eval/claims.csv still contains the REPLACE ME template rows. Replace them with real claims first.'); process.exit(2); }
  if (bad.length) console.error(`Skipped ${bad.length} row(s) with a missing claim or unknown label (CSV lines: ${bad.join(', ')}).`);
  const lim = Number(val('limit', 0)); const rows = lim ? claims.slice(0, lim) : claims;
  if (!rows.length) { console.error('No usable rows. Columns needed: claim,label'); process.exit(2); }
  const out = val('out', path.join(__dirname, 'results')); fs.mkdirSync(out, { recursive: true });
  console.log(`Evaluating ${rows.length} claims with ${sel.provider}. Retrieval is cached in eval/.cache.`);
  const res = await runEvaluation(rows, { cacheDir: path.join(__dirname, '.cache'), refresh: flag('refresh'), delay: Number(val('delay', 5500)), baseline: !flag('no-baseline'), log: console.log });
  fs.writeFileSync(path.join(out, 'report.md'), report(res, { provider: sel.provider }));
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ metrics: res.metrics, results: res.results }, null, 2));
  const cols = ['id', 'claim', 'truth', ...SYSTEMS.map(s => s[0])];
  fs.writeFileSync(path.join(out, 'results.csv'), toCsv(res.results.map(r => ({ id: r.id, claim: r.claim, truth: r.truth, ...r.preds })), cols));
  console.log(`\nDone. Wrote report.md, results.json, results.csv to ${out}`);
}

if (require.main === module) main(process.argv).catch(e => { console.error(e); process.exit(1); });
module.exports = { loadClaims, runEvaluation, report, undedupe, SYSTEMS, BASELINE_SYSTEM };