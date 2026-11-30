'use strict';
// OCR wrapper around the Tesseract engine. Returns recognised text and the mean word confidence.
// The command-line engine is used so it works offline; swap in tesseract.js here if preferred.

const { execFile } = require('child_process');

function ocrImage(path, { lang = 'eng', timeoutMs = 30000, bin = process.env.TESSERACT_BIN || 'tesseract' } = {}) {
  return new Promise(resolve => {
    execFile(bin, [path, 'stdout', '-l', lang, '--psm', '6', 'tsv'], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve({ text: '', confidence: 0, error: err.code === 'ENOENT' ? 'Tesseract is not installed.' : String(err.message).slice(0, 120) });
      const lines = new Map();
      const confs = [];
      for (const row of String(stdout).split('\n').slice(1)) {
        const c = row.split('\t');
        if (c.length < 12 || c[0] !== '5') continue;
        const word = c.slice(11).join('\t').trim();
        const conf = parseFloat(c[10]);
        if (!word || !(conf >= 0)) continue;
        const key = `${c[2]}-${c[3]}-${c[4]}`;
        lines.set(key, (lines.get(key) || []).concat(word));
        confs.push(conf);
      }
      const text = [...lines.values()].map(w => w.join(' ')).join('\n').trim();
      const confidence = confs.length ? Math.round((confs.reduce((a, b) => a + b, 0) / confs.length) * 10) / 10 : 0;
      resolve({ text, confidence });
    });
  });
}

module.exports = { ocrImage };
