'use strict';
// Tests for behaviour described in the thesis that had no test yet:
//   20  a cut-off (truncated) LLM reply still yields every complete label it contains
//   21  partial matches do not cancel a clear contradiction (rule added after the dev-set run)
//   +   GDELT query cleaning
const test = require('node:test');
const assert = require('node:assert/strict');
const { salvageLabels, validateLabels, applyStances, computeVerdict, VERDICTS } = require('../verdict');
const { gdeltQuery } = require('../evidence');
const { extractClaim } = require('../claims');

test('20 truncated LLM reply: complete labels are recovered, the cut-off one is dropped', () => {
  const cut = '{"labels":[{"index":0,"relation":"supports","reason":"same event"},' +
              '{"index":1,"relation":"contradicts","reason":"different winner"},{"index":2,"relat';
  const out = salvageLabels(cut);
  assert.ok(out, 'something should be recovered');
  assert.deepEqual(out.labels.map(l => [l.index, l.relation]), [[0, 'supports'], [1, 'contradicts']]);
  const v = validateLabels(out, 3);
  assert.equal(v.ok, true);
  assert.equal(v.labels.length, 2);
  assert.equal(salvageLabels('the model said nothing useful'), null);
  assert.equal(salvageLabels(''), null);
});

const mk = (id, pub) => ({ id, publisher: pub, url: `https://${pub}/story-${id}`, title: 'World Series result', snippet: 'Brewers beat Rays', duplicate_of: null });
const verdictFor = (claimText, relations) => {
  const claim = extractClaim(claimText);
  const items = relations.map((_, i) => mk('E' + i, `outlet${i}.com`));
  const labels = relations.map((relation, index) => ({ index, relation, reason: 'test' }));
  return computeVerdict(applyStances(items, labels, claim), { stanceMethod: 'llm' }).verdict;
};

test('21 partial matches do not cancel a clear contradiction', () => {
  const claim = 'The Tampa Bay Rays won the 2026 World Series';
  // two independent outlets contradict, one only partly matches, none fully supports -> Contradicted
  assert.equal(verdictFor(claim, ['contradicts', 'contradicts', 'partial']), VERDICTS.CONTRADICTED);
  // contradictions must outnumber partial matches, otherwise it stays undecided
  assert.equal(verdictFor(claim, ['contradicts', 'contradicts', 'partial', 'partial']), VERDICTS.INSUFFICIENT);
  // a full supporting source still makes it a genuine conflict
  assert.equal(verdictFor(claim, ['contradicts', 'contradicts', 'supports']), VERDICTS.INSUFFICIENT);
  // one contradicting outlet is still never enough
  assert.equal(verdictFor(claim, ['contradicts', 'partial']), VERDICTS.INSUFFICIENT);
});

test('gdeltQuery strips punctuation, accents, short words and operators, dedupes and caps at 8 words', () => {
  assert.equal(gdeltQuery("Kimi Antonelli's F1 title, Mexico—2026!"), 'kimi antonelli title mexico 2026');
  assert.equal(gdeltQuery('São Paulo and the rain'), 'sao paulo rain');
  assert.equal(gdeltQuery('Quake quake QUAKE Peru'), 'quake peru');
  assert.equal(gdeltQuery('one two three four five six seven eight nine ten'), 'one two three four five six seven eight');
  assert.equal(gdeltQuery('a, b!'), '');
});
