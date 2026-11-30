'use strict';
// Image and video analysis: metadata, 64-bit difference hash (dHash) via FFmpeg, Hamming-distance
// keyframe de-duplication, OCR, and claim-relative provenance flags. It makes NO deepfake claims:
// every signal is context for a human reader, never proof of authenticity or fabrication.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ocrImage } = require('./ocr');

const HAMMING_THRESHOLD = 6;
const MAX_KEYFRAMES = 5;

function run(bin, args, { encoding = 'buffer', timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => err ? reject(Object.assign(err, { stderr: String(stderr || '').slice(0, 300) })) : resolve(stdout));
  });
}

/** dHash from 72 grayscale bytes (9 wide x 8 high): bit = left pixel brighter than right neighbour. */
function dhashFromGray(buf) {
  if (!buf || buf.length < 72) throw new Error('dHash needs 72 grayscale bytes (9x8).');
  let bits = 0n;
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits = (bits << 1n) | (buf[y * 9 + x] > buf[y * 9 + x + 1] ? 1n : 0n);
  return bits.toString(16).padStart(16, '0');
}

function hamming(a, b) {
  let x = BigInt('0x' + a) ^ BigInt('0x' + b), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

async function dhashOfFile(file) {
  const gray = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=9:8:flags=area,format=gray', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { timeoutMs: 30000 });
  return dhashFromGray(gray);
}

/** Drop frames whose hash is within the Hamming threshold of a frame already kept. */
function dedupeFrames(frames, threshold = HAMMING_THRESHOLD) {
  const kept = [];
  for (const f of frames) if (!kept.some(k => hamming(k.hash, f.hash) <= threshold)) kept.push(f);
  return kept;
}

/** Scan raw bytes for provenance markers (IPTC DigitalSourceType, C2PA manifests). */
function scanProvenanceBytes(buf) {
  const s = Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf || '');
  const m = s.match(/(?:digitalsourcetype\/|DigitalSourceType[^A-Za-z]{0,12})(trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia|algorithmicMedia|digitalCapture|negativeFilm|composite|screenCapture)/i);
  return { c2pa: /c2pa|jumbf|contentcredentials/i.test(s) && /c2pa|jumb/i.test(s), digitalSourceType: m ? m[1] : null };
}

function roundGps(lat, lon) { return (Number.isFinite(lat) && Number.isFinite(lon)) ? { lat: Math.round(lat * 100) / 100, lon: Math.round(lon * 100) / 100 } : null; }

async function readImageMetadata(file) {
  let exif = {};
  try { exif = (await require('exifr').parse(file, { gps: true, tiff: true, exif: true, iptc: true, xmp: true })) || {}; } catch { /* no metadata */ }
  const taken = exif.DateTimeOriginal || exif.CreateDate || null;
  const raw = fs.readFileSync(file);
  const prov = scanProvenanceBytes(raw.subarray(0, Math.min(raw.length, 4 * 1024 * 1024)));
  return {
    hasMetadata: Object.keys(exif).length > 0,
    takenAt: taken instanceof Date && !isNaN(taken) ? taken.toISOString() : null,
    camera: [exif.Make, exif.Model].filter(Boolean).join(' ') || null,
    software: exif.Software || null,
    gps: roundGps(exif.latitude, exif.longitude),
    digitalSourceType: prov.digitalSourceType, c2pa: prov.c2pa,
  };
}

/**
 * Claim-relative provenance flags. Pure function. Flags are context, never a verdict, and the absence
 * of metadata is explicitly not treated as evidence of fabrication.
 */
function provenanceFlags(meta, claim, evidence = []) {
  const flags = [];
  const add = (level, code, text) => flags.push({ level, code, text });
  if (!meta || !meta.hasMetadata) add('info', 'no_metadata', 'No metadata was found. Metadata is often stripped by social platforms, so its absence is not proof of fabrication.');
  if (meta && meta.c2pa) add('info', 'c2pa_present', 'A C2PA Content Credentials marker was found. This records how the file was made but does not by itself prove the content is true.');
  if (meta && meta.digitalSourceType) {
    const ai = /algorithmic/i.test(meta.digitalSourceType);
    add(ai ? 'warn' : 'info', 'digital_source_type', ai ? `The file declares IPTC DigitalSourceType "${meta.digitalSourceType}", meaning the creator or tool says it was generated or edited by AI.` : `The file declares IPTC DigitalSourceType "${meta.digitalSourceType}".`);
  }
  if (meta && meta.takenAt && claim && claim.dates) {
    const taken = meta.takenAt.slice(0, 10);
    const claimDays = claim.dates.dates.filter(d => d.kind === 'day').map(d => d.iso);
    const claimMonths = claim.dates.dates.filter(d => d.kind === 'month' || d.kind === 'year').map(d => d.iso);
    if (claimDays.length && !claimDays.includes(taken)) add('warn', 'date_mismatch', `The file metadata says it was captured on ${taken}, but the claim refers to ${claimDays.join(', ')}.`);
    else if (!claimDays.length && claimMonths.length && !claimMonths.some(m => taken.startsWith(m))) add('warn', 'date_mismatch', `The file metadata says it was captured on ${taken}, which is outside the period named in the claim (${claimMonths.join(', ')}).`);
    else if (claimDays.length || claimMonths.length) add('info', 'date_consistent', `The metadata capture date (${taken}) is consistent with the date in the claim. Metadata can be edited.`);
    if (claim.dates.recent && !claimDays.length) {
      const ageDays = (Date.now() - Date.parse(meta.takenAt)) / 86400000;
      if (ageDays > 30) add('warn', 'old_media', `The claim describes a recent event, but the file metadata says it was captured ${Math.round(ageDays)} days ago.`);
    }
  }
  if (meta && meta.gps) {
    const places = (claim && claim.entities && claim.entities.places) || [];
    add('info', 'gps_present', `GPS coordinates (rounded to ~1 km) are ${meta.gps.lat}, ${meta.gps.lon}${places.length ? `; compare with the places named in the claim: ${places.join(', ')}` : ''}.`);
  }
  if (evidence.some(e => !e.duplicate_of && e.relation === 'supports') && meta && meta.takenAt) add('info', 'matching_coverage', 'Live news coverage matching the claim text was found; this does not confirm that this particular file shows that event.');
  return flags;
}

async function previewDataUri(file) {
  try {
    const jpg = await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=160:-2', '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '8', '-'], { timeoutMs: 30000 });
    return 'data:image/jpeg;base64,' + jpg.toString('base64');
  } catch { return null; }
}

async function analyzeImage(file, { claim = null, ocr = ocrImage } = {}) {
  const metadata = await readImageMetadata(file);
  const hash = await dhashOfFile(file);
  const text = await ocr(file);
  return {
    kind: 'image', metadata, hash,
    keyframes: [{ time: 0, hash, preview: await previewDataUri(file) }],
    ocr: text, flags: provenanceFlags(metadata, claim),
    reverseSearch: reverseSearchLinks(),
    disclaimer: 'This analysis does not detect deepfakes or confirm authenticity.',
  };
}

async function probeVideo(file) {
  try {
    const out = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' });
    const j = JSON.parse(out);
    const created = j.format && j.format.tags && (j.format.tags.creation_time || j.format.tags.CREATION_TIME);
    const v = (j.streams || []).find(s => s.codec_type === 'video') || {};
    return { duration: parseFloat(j.format && j.format.duration) || 0, width: v.width || null, height: v.height || null, createdAt: created ? new Date(created).toISOString() : null, hasStreams: !!(j.streams && j.streams.length) };
  } catch { return { duration: 0, width: null, height: null, createdAt: null, hasStreams: false }; }
}

async function analyzeVideo(file, { claim = null, ocr = ocrImage } = {}) {
  const info = await probeVideo(file);
  if (!info.hasStreams) { const e = new Error('The video could not be read.'); e.code = 'bad_media'; throw e; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cv-frames-'));
  try {
    await run('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'fps=1,scale=640:-2', '-frames:v', '30', path.join(dir, 'f%03d.jpg')], { timeoutMs: 90000 });
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.jpg')).sort();
    const frames = [];
    for (const [i, f] of files.entries()) frames.push({ time: i, file: path.join(dir, f), hash: await dhashOfFile(path.join(dir, f)) });
    const kept = dedupeFrames(frames).slice(0, MAX_KEYFRAMES);
    const keyframes = [];
    for (const k of kept) keyframes.push({ time: k.time, hash: k.hash, preview: await previewDataUri(k.file) });
    const text = kept.length ? await ocr(kept[0].file) : { text: '', confidence: 0 };
    const metadata = { hasMetadata: !!info.createdAt, takenAt: info.createdAt, camera: null, software: null, gps: null, digitalSourceType: null, c2pa: false };
    return { kind: 'video', metadata, info, framesSampled: frames.length, keyframes, ocr: text, flags: provenanceFlags(metadata, claim), reverseSearch: reverseSearchLinks(), disclaimer: 'This analysis does not detect deepfakes or verify that a whole video is authentic.' };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Hand-off links only: the app does not call reverse-image-search services automatically. */
function reverseSearchLinks() {
  return [{ name: 'Google Lens', url: 'https://lens.google.com/' }, { name: 'TinEye', url: 'https://tineye.com/' }, { name: 'Bing Visual Search', url: 'https://www.bing.com/visualsearch' }];
}

module.exports = { HAMMING_THRESHOLD, dhashFromGray, hamming, dhashOfFile, dedupeFrames, scanProvenanceBytes, readImageMetadata, provenanceFlags, analyzeImage, analyzeVideo, probeVideo, reverseSearchLinks, roundGps };
