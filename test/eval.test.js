'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { parseCsv, toCsv, normalizeLabel, confusionMatrix, summarize, wilson, LABELS } = require('../eval/metrics');
const { loadClaims, runEvaluation, report, undedupe } = require('../eval/evaluate');
const { extractClaim } = require('../claims');

test('parseCsv handles quotes, commas, escaped quotes, CRLF and BOM', () => {
  const rows = parseCsv('﻿claim,label\r\n"Hello, ""world""",Supported\r\nplain,Contradicted\r\n\r\n');
  assert.deepEqual(rows, [{ claim: 'Hello, "world"', label: 'Supported' }, { claim: 'plain', label: 'Contradicted' }]);
});

test('toCsv round-trips through parseCsv', () => {
  const rows = [{ a: 'x,y', b: 'say "hi"' }];
  assert.deepEqual(parseCsv(toCsv(rows, ['a', 'b'])), rows);
});

test('normalizeLabel accepts common spellings and rejects junk', () => {
  assert.equal(normalizeLabel('supported'), 'Supported');
  assert.equal(normalizeLabel('Partial'), 'Partially Supported');
  assert.equal(normalizeLabel('FALSE'), 'Contradicted');
  assert.equal(normalizeLabel('insufficient'), 'Insufficient Evidence');
  assert.equal(normalizeLabel('banana'), null);
  assert.equal(normalizeLabel(''), null);
});

test('summarize computes accuracy, F1, false-support and abstention', () => {
  const pairs = [
    { truth: 'Supported', pred: 'Supported' }, { truth: 'Supported', pred: 'Insufficient Evidence' },
    { truth: 'Contradicted', pred: 'Contradicted' }, { truth: 'Contradicted', pred: 'Supported' },
  ];
  const s = summarize(pairs);
  assert.equal(s.n, 4);
  assert.equal(s.accuracy, 0.5);
  assert.equal(s.falseSupport, 1);
  assert.equal(s.falseSupportRate, 0.5);
  assert.equal(s.abstentionRate, 0.25);
  assert.equal(s.precisionWhenDecisive, 2 / 3);
  assert.equal(s.perClass.Supported.precision, 0.5);
  assert.equal(s.perClass.Supported.recall, 0.5);
  assert.ok(Math.abs(s.perClass.Contradicted.f1 - 2 / 3) < 1e-9); // precision 1, recall 0.5
  assert.ok(s.accuracyCI.low < 0.5 && s.accuracyCI.high > 0.5);
});

test('wilson interval is sane at the edges', () => {
  assert.deepEqual(wilson(0, 0), { low: 0, high: 0 });
  const w = wilson(10, 10); assert.ok(w.high === 1 && w.low > 0.6);
});

test('confusionMatrix ignores unknown labels', () => {
  const { matrix, n } = confusionMatrix([{ truth: 'Supported', pred: 'Supported' }, { truth: 'x', pred: 'Supported' }]);
  assert.equal(n, 1); assert.equal(matrix.Supported.Supported, 1);
});

test('loadClaims keeps good rows and reports bad CSV lines', () => {
  const { claims, bad } = loadClaims('claim,label\nA claim,supported\n,Supported\nB claim,nonsense\nC claim,Contradicted\n');
  assert.equal(claims.length, 2);
  assert.deepEqual(bad, [3, 4]);
});

test('undedupe gives a syndicated copy the stance of its original and its own publisher', () => {
  const claim = extractClaim('Flooding in Nepal displaced families');
  const items = [
    { id: 'E0', publisher: 'A', url: 'https://a.com/1', title: 't', snippet: '', duplicate_of: null },
    { id: 'E1', publisher: 'B', url: 'https://b.com/1', title: 't', snippet: '', duplicate_of: 'E0' },
  ];
  const out = undedupe(items, { labels: [{ index: 0, relation: 'supports', reason: 'ok' }] }, claim);
  assert.equal(out[1].relation, 'supports');
  assert.equal(out[1].duplicate_of, null);
});

test('runEvaluation scores every system on the same cached evidence, with stubs', async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evalcache-'));
  let retrieveCalls = 0, llmCalls = 0;
  const mk = (id, pub, url, dup = null) => ({ id, publisher: pub, url, title: 'Flood in Nepal', snippet: 's', duplicate_of: dup });
  const retrieve = async () => { retrieveCalls++; return { items: [mk('E0', 'A', 'https://a.com/1'), mk('E1', 'B', 'https://b.com/1', 'E0')], errors: [] }; };
  const enrich = async items => ({ items, read: 0, attempted: 0, failed: [] });
  const compare = async (claim, items) => ({ method: 'llm', labels: [{ index: 0, relation: 'supports', reason: 'same event' }], note: '' });
  const llm = async () => { llmCalls++; return { text: '{"label":"Supported"}' }; };
  const rows = [{ id: '1', claim: 'Flooding in Nepal displaced thousands', truth: 'Insufficient Evidence', notes: '' }];
  const a = await runEvaluation(rows, { cacheDir, retrieve, enrich, compare, llm });
  const p = a.results[0].preds;
  assert.equal(p.full, 'Insufficient Evidence');      // one distinct publisher after de-duplication
  assert.equal(p.single_source, 'Supported');         // ablation: one publisher is enough
  assert.equal(p.no_dedupe, 'Supported');             // ablation: the syndicated copy counts as a second publisher
  assert.equal(p.snippets_only, 'Insufficient Evidence');
  assert.equal(p.baseline, 'Supported');
  assert.equal(a.metrics.full.accuracy, 1);
  assert.equal(a.metrics.baseline.accuracy, 0);
  const b = await runEvaluation(rows, { cacheDir, retrieve, enrich, compare, llm }); // second run: all from cache
  assert.equal(retrieveCalls, 1); assert.equal(llmCalls, 1);
  assert.deepEqual(b.results[0].preds, p);
  const md = report(a, { date: '2026-01-01' });
  assert.match(md, /Overall comparison/); assert.match(md, /confusion matrix/);
  LABELS.forEach(l => assert.ok(md.includes(l)));
});

test('an unassessed run abstains instead of guessing, and a failing claim is excluded', async () => {
  const retrieve = async claim => { if (/boom/.test(claim.text)) throw new Error('network down'); return { items: [], errors: [] }; };
  const enrich = async items => ({ items, read: 0, attempted: 0, failed: [] });
  const compare = async () => ({ method: 'unavailable', labels: [], note: '' });
  const rows = [{ id: '1', claim: 'Something happened', truth: 'Supported', notes: '' }, { id: '2', claim: 'boom claim', truth: 'Supported', notes: '' }];
  const r = await runEvaluation(rows, { retrieve, enrich, compare, baseline: false });
  assert.equal(r.results[0].preds.full, 'Insufficient Evidence');
  assert.equal(r.skipped, 1);
  assert.equal(r.metrics.full.n, 1);
});
