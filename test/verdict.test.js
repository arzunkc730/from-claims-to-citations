'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeVerdict, applyStances, validateLabels, cleanJson, clip, MAX_REASON } = require('../verdict');
const { extractClaim } = require('../claims');

const it = (id, publisher, relation, extra = {}) => ({ id, publisher, relation, title: 't' + id, snippet: '', url: `https://${publisher.replace(/\W/g, '')}.com/${id}`, duplicate_of: null, ...extra });
const V = items => computeVerdict(items, { stanceMethod: 'llm' }).verdict;

test('1 irrelevant-only evidence -> Insufficient Evidence', () => assert.equal(V([it('E0', 'A', 'irrelevant'), it('E1', 'B', 'irrelevant')]), 'Insufficient Evidence'));
test('2 fact-check contradiction alone -> Contradicted', () => assert.equal(V([it('E0', 'Snopes', 'contradicts', { isFactCheck: true })]), 'Contradicted'));
test('3 two distinct publishers contradict -> Contradicted', () => assert.equal(V([it('E0', 'A', 'contradicts'), it('E1', 'B', 'contradicts')]), 'Contradicted'));
test('4 single outlet contradicts -> Insufficient Evidence', () => assert.equal(V([it('E0', 'A', 'contradicts')]), 'Insufficient Evidence'));
test('5 support and contradiction coexist -> Insufficient Evidence', () => assert.equal(V([it('E0', 'A', 'supports'), it('E1', 'B', 'contradicts'), it('E2', 'C', 'supports')]), 'Insufficient Evidence'));
test('6 fact-check contradicts while coverage supports -> Insufficient Evidence', () => assert.equal(V([it('E0', 'Snopes', 'contradicts', { isFactCheck: true }), it('E1', 'A', 'supports'), it('E2', 'B', 'supports')]), 'Insufficient Evidence'));
test('7 fact-check supports -> Supported; so do two distinct publishers', () => {
  assert.equal(V([it('E0', 'PolitiFact', 'supports', { isFactCheck: true })]), 'Supported');
  assert.equal(V([it('E0', 'A', 'supports'), it('E1', 'B', 'supports')]), 'Supported');
});
test('8 single supporting outlet -> Insufficient Evidence', () => assert.equal(V([it('E0', 'A', 'supports')]), 'Insufficient Evidence'));
test('9 core confirmed but details differ -> Partially Supported', () => assert.equal(V([it('E0', 'A', 'partial'), it('E1', 'B', 'supports')]), 'Partially Supported'));
test('10 neutral-only evidence -> Insufficient Evidence', () => assert.equal(V([it('E0', 'A', 'neutral'), it('E1', 'B', 'neutral')]), 'Insufficient Evidence'));
test('11 numeric mismatch is never Supported', () => {
  const claim = extractClaim('A magnitude 7.1 earthquake struck Chile');
  const items = [it('E0', 'USGS', 'x', { title: 'M 5.2 quake', snippet: 'Magnitude 5.2 earthquake, Chile.' }), it('E1', 'BBC', 'x', { title: 'Quake in Chile', snippet: 'A magnitude 4.9 earthquake hit Chile.' })];
  const staged = applyStances(items, [{ index: 0, relation: 'supports', reason: 'same place' }, { index: 1, relation: 'supports', reason: 'same place' }], claim);
  assert.ok(staged.every(i => i.relation === 'partial'));
  assert.notEqual(V(staged), 'Supported');
});
test('12 negation scoped to a sub-proposition does not contradict the whole claim', () => {
  const claim = extractClaim('A strong earthquake struck the northern coast of Japan, with no casualties reported');
  assert.equal(claim.negation.scoped, true);
  const staged = applyStances([it('E0', 'A', 'x'), it('E1', 'B', 'x')], [{ index: 0, relation: 'contradicts', reason: 'x', basis: 'scoped_negation' }, { index: 1, relation: 'supports', reason: 'y' }], claim);
  assert.equal(staged[0].relation, 'partial');
  assert.notEqual(V(staged), 'Contradicted');
});
test('13 no comparison service -> Insufficient Evidence with an operational note', () => {
  const r = computeVerdict([it('E0', 'A', 'supports')], { stanceMethod: 'unavailable' });
  assert.equal(r.verdict, 'Insufficient Evidence'); assert.match(r.note, /not assessed/); assert.match(r.summary, /operational limitation/);
});
test('14 failed comparison -> Insufficient Evidence with a failure note', () => {
  const r = computeVerdict([], { stanceMethod: 'comparison_failed', note: 'boom' });
  assert.equal(r.verdict, 'Insufficient Evidence'); assert.equal(r.note, 'boom');
});
test('15 syndicated duplicates never count as independent sources', () => assert.equal(V([it('E0', 'A', 'supports'), it('E1', 'B', 'supports', { duplicate_of: 'E0' })]), 'Insufficient Evidence'));
test('16 unknown labels and out-of-range indexes are rejected', () => {
  const v = validateLabels({ labels: [{ index: 0, relation: 'supports' }, { index: 9, relation: 'supports' }, { index: 1, relation: 'maybe' }, { index: 'x', relation: 'supports' }] }, 2);
  assert.equal(v.labels.length, 1); assert.equal(v.rejected, 3);
  const staged = applyStances([it('E0', 'A', 'x'), it('E1', 'B', 'x')], v.labels, null);
  assert.equal(staged[1].relation, 'irrelevant');
});
test('17 fenced / prose-wrapped model output is cleaned and parsed; garbage returns null', () => {
  assert.deepEqual(cleanJson('```json\n{"labels":[]}\n```'), { labels: [] });
  assert.deepEqual(cleanJson('Here you go: {"labels":[{"index":0,"relation":"supports"}]} thanks'), { labels: [{ index: 0, relation: 'supports' }] });
  assert.equal(cleanJson('not json at all'), null); assert.equal(cleanJson(null), null);
});
test('18 long reasons and notes are truncated', () => {
  const v = validateLabels([{ index: 0, relation: 'supports', reason: 'x'.repeat(900) }], 1);
  assert.ok(v.labels[0].reason.length <= MAX_REASON);
  assert.ok(computeVerdict([], { stanceMethod: 'comparison_failed', note: 'n'.repeat(2000) }).note.length <= 600);
  assert.equal(clip(null, 5), '');
});
test('19 publisher variants (www, case, spacing) count as one publisher', () => {
  assert.equal(V([it('E0', 'Reuters', 'supports'), it('E1', 'www.reuters', 'supports')]).replace('Supported', 'S'), 'Insufficient Evidence');
});
