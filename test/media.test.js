'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const m = require('../media');
const { extractClaim } = require('../claims');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-test-'));
const png = path.join(tmp, 'a.png'), png2 = path.join(tmp, 'b.png'), mp4 = path.join(tmp, 'v.mp4'), bad = path.join(tmp, 'bad.mp4');
const ff = a => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
const HAVE_FFMPEG = require('child_process').spawnSync('ffmpeg', ['-version']).status === 0;
const NEEDS = { skip: HAVE_FFMPEG ? false : 'FFmpeg is not installed (brew install ffmpeg)' };
test.before(() => {
  if (!HAVE_FFMPEG) return;
  ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=1', '-frames:v', '1', png]);
  ff(['-f', 'lavfi', '-i', 'gradients=size=320x240:rate=1:seed=7', '-frames:v', '1', png2]);
  ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=5:duration=6', '-pix_fmt', 'yuv420p', mp4]);
  fs.writeFileSync(bad, 'this is not a video');
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const noOcr = async () => ({ text: '', confidence: 0 });

test('dhashFromGray is deterministic 16-hex and rejects short buffers', () => {
  const g = Buffer.from(Array.from({ length: 72 }, (_, i) => (i * 37) % 256));
  assert.equal(m.dhashFromGray(g), m.dhashFromGray(g)); assert.match(m.dhashFromGray(g), /^[0-9a-f]{16}$/); assert.throws(() => m.dhashFromGray(Buffer.alloc(10)));
});
test('hamming distance basics', () => { assert.equal(m.hamming('0000000000000000', 'ffffffffffffffff'), 64); assert.equal(m.hamming('00000000000000ff', '0000000000000000'), 8); assert.equal(m.hamming('abc0000000000000', 'abc0000000000000'), 0); });
test('dedupeFrames keeps frames beyond the Hamming threshold only', () => {
  const kept = m.dedupeFrames([{ hash: '0000000000000000' }, { hash: '0000000000000003' }, { hash: 'ffffffffffffffff' }, { hash: '00000000000000ff' }]);
  assert.deepEqual(kept.map(f => f.hash), ['0000000000000000', 'ffffffffffffffff', '00000000000000ff']);
});
test('dHash of a real image via FFmpeg is stable and differs between different images', NEEDS, async () => {
  const a1 = await m.dhashOfFile(png), a2 = await m.dhashOfFile(png), b = await m.dhashOfFile(png2);
  assert.equal(a1, a2); assert.ok(m.hamming(a1, b) > 0);
});
test('scanProvenanceBytes finds IPTC DigitalSourceType and C2PA markers', () => {
  assert.equal(m.scanProvenanceBytes(Buffer.from('xx http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia yy')).digitalSourceType, 'trainedAlgorithmicMedia');
  assert.equal(m.scanProvenanceBytes(Buffer.from('....jumb c2pa.manifest....')).c2pa, true);
  assert.deepEqual(m.scanProvenanceBytes(Buffer.from('plain bytes')), { c2pa: false, digitalSourceType: null });
});
test('roundGps rounds to about 1 km and rejects non-numbers', () => { assert.deepEqual(m.roundGps(39.46975, -0.37739), { lat: 39.47, lon: -0.38 }); assert.equal(m.roundGps(undefined, 1), null); });
test('flags: missing metadata is informational, never an accusation', () => {
  const f = m.provenanceFlags({ hasMetadata: false }, null); assert.equal(f[0].code, 'no_metadata'); assert.equal(f[0].level, 'info'); assert.match(f[0].text, /not proof of fabrication/);
});
test('flags: capture date contradicting a dated claim raises a warning', () => {
  const f = m.provenanceFlags({ hasMetadata: true, takenAt: '2019-05-01T00:00:00.000Z' }, extractClaim('Flooding in Valencia on 2024-10-29')); assert.ok(f.some(x => x.code === 'date_mismatch' && x.level === 'warn'));
});
test('flags: consistent date is reported neutrally', () => {
  const f = m.provenanceFlags({ hasMetadata: true, takenAt: '2024-10-29T12:00:00.000Z' }, extractClaim('Flooding in Valencia on 2024-10-29')); assert.ok(f.some(x => x.code === 'date_consistent')); assert.ok(!f.some(x => x.code === 'date_mismatch'));
});
test('flags: old media attached to a "recent" claim is flagged', () => {
  const f = m.provenanceFlags({ hasMetadata: true, takenAt: '2020-01-01T00:00:00.000Z' }, extractClaim('A huge fire broke out today in the port')); assert.ok(f.some(x => x.code === 'old_media'));
});
test('flags: AI DigitalSourceType warns, C2PA is neutral', () => {
  const f = m.provenanceFlags({ hasMetadata: true, digitalSourceType: 'trainedAlgorithmicMedia', c2pa: true }, null);
  assert.ok(f.some(x => x.code === 'digital_source_type' && x.level === 'warn')); assert.ok(f.some(x => x.code === 'c2pa_present' && x.level === 'info'));
});
test('analyzeImage returns hash, keyframe preview, OCR result, no-deepfake disclaimer and hand-off links', NEEDS, async () => {
  const r = await m.analyzeImage(png, { ocr: async () => ({ text: 'HELLO', confidence: 91 }) });
  assert.equal(r.kind, 'image'); assert.match(r.hash, /^[0-9a-f]{16}$/); assert.match(r.keyframes[0].preview, /^data:image\/jpeg;base64,/); assert.equal(r.ocr.text, 'HELLO'); assert.match(r.disclaimer, /does not detect deepfakes/); assert.ok(r.reverseSearch.length >= 2);
});
test('analyzeVideo samples frames, keeps at most 5 distinct keyframes and cleans up temp files', NEEDS, async () => {
  const before = fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('cv-frames-')).length;
  const r = await m.analyzeVideo(mp4, { ocr: noOcr });
  assert.equal(r.kind, 'video'); assert.ok(r.framesSampled >= 5); assert.ok(r.keyframes.length >= 1 && r.keyframes.length <= 5); assert.ok(r.info.duration > 5);
  assert.equal(fs.readdirSync(os.tmpdir()).filter(f => f.startsWith('cv-frames-')).length, before);
});
test('analyzeVideo rejects a corrupted file with a clear error code', async () => assert.rejects(() => m.analyzeVideo(bad, { ocr: noOcr }), e => e.code === 'bad_media'));
