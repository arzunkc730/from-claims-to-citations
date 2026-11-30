'use strict';
// Single-page frontend: home (four input types), result (verdict, highlighted claim, rule trace,
// footnote-style evidence, source balance), history (filter by verdict). No external requests.
(function () {
  const app = document.getElementById('app');

  /* ---------- helpers ---------- */
  function visitorId() {
    try {
      let v = localStorage.getItem('cv_visitor');
      if (!v) { v = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9_-]/g, ''); localStorage.setItem('cv_visitor', v); }
      return v;
    } catch { return window.__cvVisitor || (window.__cvVisitor = 'v' + Math.random().toString(36).slice(2) + Date.now()); }
  }
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const safeUrl = u => /^https?:\/\//i.test(u) ? u : '#';
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const fmtDate = d => d ? new Date(d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'date unknown';

  async function api(path, opts = {}) {
    const res = await fetch(path, { ...opts, headers: { 'X-Visitor-Id': visitorId(), ...(opts.headers || {}) } });
    let body = null; try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status}).`);
    return body;
  }

  const VERDICT = {
    'Supported': { cls: 'v-supported', icon: '<path d="M18 31l8 8 16-18" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>' },
    'Partially Supported': { cls: 'v-partially', icon: '<path d="M32 12a20 20 0 0 0 0 40z" fill="currentColor"/>' },
    'Contradicted': { cls: 'v-contradicted', icon: '<path d="M22 22l20 20M42 22L22 42" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"/>' },
    'Insufficient Evidence': { cls: 'v-insufficient', icon: '<path d="M25 25a7 7 0 1 1 10 6c-3 2-3 4-3 6" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"/><circle cx="32" cy="46" r="3" fill="currentColor"/>' },
  };
  const vInfo = v => VERDICT[v] || VERDICT['Insufficient Evidence'];
  const seal = v => `<svg class="seal" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29" fill="none" stroke="currentColor" stroke-width="3"/><circle cx="32" cy="32" r="24" fill="none" stroke="currentColor" stroke-width="1" opacity=".5"/>${vInfo(v).icon}</svg>`;

  const ICON = {
    text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
    url: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.8"/><path d="m21 16-5-5-9 9"/></svg>',
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="13" height="14" rx="3"/><path d="m16 10 5-3v10l-5-3"/></svg>',
    upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4m0 0-4 4m4-4 4 4"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>',
    tick: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>',
  };
  const relCls = r => ({ supports: 'v-supported', partial: 'v-partially', contradicts: 'v-contradicted' }[r] || 'v-insufficient');
  const relLabel = r => ({ supports: 'Supports', partial: 'Partly supports', contradicts: 'Contradicts' }[r] || 'No verdict');
  const AV = ['#1E2A78', '#7A3E9D', '#B3541E', '#1F5FA8', '#8A6D00', '#A42F52', '#2E7D5B', '#555E8A'];
  const avatar = name => { let h = 0; for (const c of String(name || '?')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `<span class="av" style="background:${AV[h % AV.length]}" aria-hidden="true">${esc((String(name || '?').trim()[0] || '?').toUpperCase())}</span>`; };

  /* ---------- claim highlighting (extracted entities, numbers, dates) ---------- */
  function highlight(text, info) {
    const terms = new Set();
    const ents = (info && info.entities) || {};
    [...(ents.people || []), ...(ents.places || []), ...(ents.organizations || [])].forEach(t => t && terms.add(t));
    (ents.numbers || []).forEach(n => n.raw && terms.add(n.raw));
    const ranges = [];
    for (const t of terms) { let i = text.indexOf(t); while (i !== -1) { ranges.push([i, i + t.length]); i = text.indexOf(t, i + t.length); } }
    const re = /\b\d{4}-\d{2}-\d{2}\b|\b(?:January|February|March|April|May|June|July|August|September|October|November|December)(?:\s+\d{1,2}(?:st|nd|rd|th)?)?,?\s+\d{4}\b|\b(?:today|yesterday|this week|this month)\b/gi;
    for (const m of text.matchAll(re)) ranges.push([m.index, m.index + m[0].length]);
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const r of ranges) { const l = merged[merged.length - 1]; if (l && r[0] <= l[1]) l[1] = Math.max(l[1], r[1]); else merged.push([...r]); }
    let out = '', pos = 0;
    for (const [s, e] of merged) { out += esc(text.slice(pos, s)) + '<mark>' + esc(text.slice(s, e)) + '</mark>'; pos = e; }
    return out + esc(text.slice(pos));
  }

  /* ---------- explain the verdict in plain words (mirrors the rules in verdict.js) ---------- */
  function ruleText(r) {
    const a = r.analysis || {}, c = a.counts || {}, ev = (r.evidence || []).filter(e => !e.duplicate_of);
    const fc = rel => ev.some(e => e.isFactCheck && e.relation === rel);
    const sup = c.supports || 0, par = c.partial || 0, con = c.contradicts || 0;
    if (a.stanceMethod === 'unavailable' || a.stanceMethod === 'comparison_failed') return 'The comparison step did not run, so the sources could not be assessed. The system never guesses, so the answer is Insufficient Evidence. This says nothing about whether the claim is true.';
    if (a.stanceMethod === 'none') return 'No claim text was available, so there was nothing to compare.';
    if (sup + par > 0 && con > 0) return 'Some independent sources support the claim and others contradict it. Conflicting evidence is never resolved in either direction.';
    switch (r.verdict) {
      case 'Contradicted': return fc('contradicts') ? 'A fact-checking organisation contradicts the claim and no source supports it.' : `${plural(con, 'independent publisher')} contradict the claim and none support it. Two publishers, or one fact-check, are needed.`;
      case 'Supported': return fc('supports') ? 'A fact-checking organisation supports the claim and no source contradicts it.' : `${plural(sup, 'independent publisher')} support the claim and none contradict it. Two publishers, or one fact-check, are needed.`;
      case 'Partially Supported': return 'Independent sources confirm the core of the claim but differ on details such as numbers, scope or timing.';
      default:
        if (sup + par === 1 || con === 1) return 'Only one outlet speaks to the claim. One outlet is never enough, whichever way it points.';
        return ev.length ? 'The sources are about the same topic, but none of them confirms or refutes the claim.' : 'No sources were found for this claim.';
    }
  }
  function traceSteps(r) {
    const a = r.analysis || {}, c = a.counts || {}, ci = a.claimInfo || {}, ents = ci.entities || {};
    const all = r.evidence || [];
    const pubs = new Set(all.map(e => e.publisher)).size;
    const found = [...(ents.people || []), ...(ents.places || []), ...(ents.organizations || [])].length + (ents.numbers || []).length;
    const errs = (a.sourceErrors || []).length;
    const method = a.stanceMethod === 'llm' ? `Each source was labelled against the claim by ${esc(a.provider || 'the language model')}, using only its headline and snippet.` : 'The comparison service was not available.';
    return [
      ['Claim read', `${found === 1 ? '1 name, place or number' : found + ' names, places, numbers or dates'} picked out of the text (highlighted above).`],
      ['Sources searched', `${plural(all.length, 'item')} from ${plural(pubs, 'publisher')}.${(a.enrichment && a.enrichment.read) ? ` ${plural(a.enrichment.read, 'article')} read in full.` : ''}${errs ? ` ${plural(errs, 'source')} could not be reached.` : ''}${a.query ? ` Search: <code class="h">${esc(a.query)}</code>` : ''}`],
      ['Copies removed', c.duplicates ? `${plural(c.duplicates, 'syndicated copy')} set aside, so each publisher counts once.` : 'No syndicated copies were found.'],
      ['Sources compared', method],
      ['Rules applied', `<span class="rule">${esc(ruleText(r))}</span>`],
    ];
  }

  /* ---------- views ---------- */
  const EXAMPLES = [
    'Flash floods destroyed buildings in central Nepal in October 2026.',
    'A magnitude 6.8 earthquake struck Japan this week.',
    'The World Health Organization declared a new global health emergency yesterday.',
  ];
  const TABS = [['text', 'Text'], ['url', 'Article link'], ['image', 'Image'], ['video', 'Video']];
  const STEPS = ['Reading your input', 'Searching news, Wikipedia and event feeds', 'Setting aside duplicate coverage', 'Comparing sources with the claim', 'Applying the verdict rules'];

  function viewHome() {
    app.innerHTML = `
      <section class="hero">
        <div>
          <h1>Check a claim against <mark>real sources</mark>.</h1>
          <p class="lede">Paste a claim, an article link, an image or a video. You get a verdict and the sources behind it. When the evidence is thin, the answer says so.</p>
          <ul class="points"><li>${ICON.tick}Two independent publishers needed</li><li>${ICON.tick}Copies counted once</li><li>${ICON.tick}Every source linked</li></ul>
        </div>
        <figure class="specimen" aria-label="Example of how a result reads">
          <p class="cap"><i></i>How a result reads</p>
          <p class="sc">Flash floods <mark>destroyed</mark> buildings in <mark>central Nepal</mark> in <mark>October 2026</mark>.<sup>1</sup><sup>2</sup></p>
          <ul class="rail">
            <li class="v-supported"><span class="n">1</span><span>Outlet A</span><span class="st">Supports</span></li>
            <li class="v-supported"><span class="n">2</span><span>Outlet B</span><span class="st">Supports</span></li>
            <li class="v-insufficient copy"><span class="n">3</span><span>Outlet C, copy of 1</span><span class="st">Not counted</span></li>
          </ul>
          <div class="mini v-supported">${seal('Supported')}<div><b>Supported</b><span>Two independent publishers back the claim.</span></div></div>
        </figure>
      </section>
      <section class="panel" aria-label="Check a claim">
        <div class="tabs" role="tablist" aria-label="Input type"></div>
        <form id="f" novalidate><div id="fields"></div>
          <div class="row"><button class="btn" type="submit">Check claim</button><div class="examples" id="ex"></div></div>
          <div id="err" role="alert"></div><ol class="progress" id="prog" hidden></ol>
        </form>
      </section>
      <ul class="legend" aria-label="The four possible verdicts">
        <li class="v-supported">${seal('Supported')}<b>Supported</b><span>Two independent publishers, or a fact-check, back the claim.</span></li>
        <li class="v-partially">${seal('Partially Supported')}<b>Partially supported</b><span>Sources confirm the core but differ on details.</span></li>
        <li class="v-contradicted">${seal('Contradicted')}<b>Contradicted</b><span>Two independent publishers, or a fact-check, refute it.</span></li>
        <li class="v-insufficient">${seal('Insufficient Evidence')}<b>Insufficient evidence</b><span>Too little, or conflicting. Never a guess.</span></li>
      </ul>`;
    const tabs = app.querySelector('.tabs'), fields = app.querySelector('#fields'), form = app.querySelector('#f'), err = app.querySelector('#err'), prog = app.querySelector('#prog'), ex = app.querySelector('#ex');
    let mode = 'text';
    const render = () => {
      tabs.innerHTML = TABS.map(([k, n]) => `<button type="button" class="tab" role="tab" data-k="${k}" aria-selected="${k === mode}">${ICON[k]}${n}</button>`).join('');
      fields.innerHTML = {
        text: `<label for="t">Claim <span class="count" id="cnt" aria-hidden="true"></span></label><textarea id="t" maxlength="5000" placeholder="Write one claim as a full sentence."></textarea>`,
        url: `<label for="u">Article link</label><input id="u" type="url" placeholder="https://example.com/news/story"><p class="hint">The first factual claim in the article is checked. The others are listed so you can check them next.</p>`,
        image: `<label for="fi">Image file</label><label class="drop" for="fi">${ICON.upload}<b>Drop an image here or choose one</b><span>JPEG, PNG or WebP, up to 25 MB</span><span class="fname"></span><input id="fi" type="file" accept="image/*"></label><label for="c">What does the image claim to show?</label><input id="c" type="text" placeholder="e.g. Flooding in Valencia on 29 October 2024"><p class="hint">Without a caption, any text found inside the image is used as the claim. The file is deleted right after analysis.</p>`,
        video: `<label for="fv">Video file</label><label class="drop" for="fv">${ICON.upload}<b>Drop a video here or choose one</b><span>Up to 100 MB</span><span class="fname"></span><input id="fv" type="file" accept="video/*"></label><label for="c">What does the video claim to show?</label><input id="c" type="text" placeholder="Describe the claim to check"><p class="hint">Keyframes are extracted and hashed, then the file is deleted.</p>`,
      }[mode];
      ex.innerHTML = mode === 'text' ? '<span>Try:</span>' + EXAMPLES.map((e, i) => `<button type="button" class="chip" data-i="${i}">${esc(e.length > 46 ? e.slice(0, 44) + '…' : e)}</button>`).join('') : '';
      err.innerHTML = '';
      const t = fields.querySelector('#t'), cnt = fields.querySelector('#cnt');
      if (t && cnt) t.addEventListener('input', () => { cnt.textContent = t.value.length ? t.value.length + ' characters' : ''; });
      const dz = fields.querySelector('.drop');
      if (dz) {
        const inp = dz.querySelector('input'), nm = dz.querySelector('.fname');
        inp.addEventListener('change', () => { nm.textContent = inp.files[0] ? inp.files[0].name : ''; });
        ['dragenter', 'dragover'].forEach(n => dz.addEventListener(n, () => dz.classList.add('over')));
        ['dragleave', 'drop'].forEach(n => dz.addEventListener(n, () => dz.classList.remove('over')));
      }
    };
    tabs.addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) { mode = b.dataset.k; render(); } });
    ex.addEventListener('click', e => { const b = e.target.closest('.chip'); if (b) { const t = form.querySelector('#t'); t.value = EXAMPLES[+b.dataset.i]; t.focus(); } });
    form.addEventListener('submit', async e => {
      e.preventDefault(); err.innerHTML = '';
      const btn = form.querySelector('.btn'); btn.disabled = true;
      prog.hidden = false; let step = 0;
      const paint = () => { prog.innerHTML = STEPS.map((s, i) => `<li class="${i < step ? 'done' : i === step ? 'on' : ''}"><span class="pip">${i < step ? '✓' : ''}</span>${esc(s)}</li>`).join(''); };
      paint(); const timer = setInterval(() => { if (step < STEPS.length - 1) { step++; paint(); } }, 2200);
      try {
        let rec;
        if (mode === 'text') rec = await api('/api/verify/text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: form.querySelector('#t').value }) });
        else if (mode === 'url') rec = await api('/api/verify/url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: form.querySelector('#u').value }) });
        else {
          const file = form.querySelector(mode === 'image' ? '#fi' : '#fv').files[0];
          if (!file) throw new Error(`Choose ${mode === 'image' ? 'an image' : 'a video'} file first.`);
          const fd = new FormData(); fd.append('file', file); fd.append('claim', form.querySelector('#c').value);
          rec = await api(`/api/verify/${mode}`, { method: 'POST', body: fd });
        }
        location.hash = `#/result/${rec.id}`;
      } catch (ex2) { err.innerHTML = `<div class="error">${esc(ex2.message)}</div>`; prog.hidden = true; }
      finally { clearInterval(timer); btn.disabled = false; }
    });
    render();
  }

  function footnote(e) {
    return `<div class="fn ${relCls(e.relation)} ${e.duplicate_of ? 'dup' : ''}"><div class="mk">${esc(e.id)}</div><div>
      <div class="ttl">${avatar(e.publisher)}<a href="${esc(safeUrl(e.url))}" target="_blank" rel="noopener noreferrer">${esc(e.title)}</a></div>
      <p class="meta">${esc(e.publisher)} · ${esc(fmtDate(e.publishedAt))}${e.duplicate_of ? '' : `<span class="tag" style="color:var(--vc);background:var(--vbg)">${relLabel(e.relation)}</span>`}${e.isFactCheck ? '<span class="tag fc">Fact-check</span>' : ''}${e.duplicate_of ? `<span class="tag">Copy of ${esc(e.duplicate_of)}</span>` : ''}</p>
      ${e.excerpt ? `<p class="snip"><span class="tag fc">Article text read</span> ${esc(e.excerpt)}</p>` : e.snippet ? `<p class="snip">${esc(e.snippet)}</p>` : ''}${e.reason ? `<p class="why">${esc(e.reason)}</p>` : ''}</div></div>`;
  }
  function groupBlock(title, dotCls, items) {
    if (!items.length) return '';
    return `<div class="group"><h4><span class="dot ${dotCls}"></span>${esc(title)} <span class="ct">${items.length}</span></h4>${items.map(footnote).join('')}</div>`;
  }
  function mediaCard(m) {
    if (!m) return '';
    const md = m.metadata || {};
    return `<section class="card"><h3>${m.kind === 'video' ? 'Video' : 'Image'} analysis</h3>
      <p class="eyebrow">Context for your own judgement, not proof. ${esc(m.disclaimer || '')}</p>
      <div class="frames">${(m.keyframes || []).map(k => `<figure>${k.preview ? `<img alt="Keyframe${m.kind === 'video' ? ' at ' + k.time + ' seconds' : ''}" src="${esc(k.preview)}">` : ''}<figcaption>${m.kind === 'video' ? k.time + 's · ' : ''}dHash <code class="h">${esc(k.hash)}</code></figcaption></figure>`).join('')}</div>
      ${(m.flags || []).map(f => `<div class="flag ${esc(f.level)}">${esc(f.text)}</div>`).join('')}
      <details><summary>Metadata and text found in the file</summary>
        <p>Captured: ${esc(md.takenAt || 'not recorded')} · Camera: ${esc(md.camera || 'not recorded')} · Software: ${esc(md.software || 'not recorded')}${md.gps ? ` · GPS (rounded): ${esc(md.gps.lat)}, ${esc(md.gps.lon)}` : ''}</p>
        <p><strong>Text in the file</strong> (OCR confidence ${esc((m.ocr && m.ocr.confidence) || 0)}%):<br>${esc((m.ocr && m.ocr.text) || 'No readable text found.')}</p></details>
      <p class="hint">See where else this file appeared: ${(m.reverseSearch || []).map(l => `<a href="${esc(safeUrl(l.url))}" target="_blank" rel="noopener noreferrer">${esc(l.name)}</a>`).join(', ')}.</p></section>`;
  }

  async function viewResult(id) {
    app.innerHTML = '<p class="empty">Loading…</p>';
    try {
      const r = await api(`/api/verifications/${encodeURIComponent(id)}`);
      const a = r.analysis || {}, vi = vInfo(r.verdict);
      const ev = r.evidence || [];
      const live = ev.filter(e => !e.duplicate_of), dups = ev.filter(e => e.duplicate_of);
      const sup = live.filter(e => e.relation === 'supports'), par = live.filter(e => e.relation === 'partial'), con = live.filter(e => e.relation === 'contradicts');
      const oth = live.filter(e => !['supports', 'partial', 'contradicts'].includes(e.relation));
      const tot = Math.max(1, live.length), pct = n => (n / tot * 100).toFixed(1) + '%';
      const c = a.counts || {};
      app.innerHTML = `<a class="back" href="#/">← Check another claim</a>
      <section class="verdict ${vi.cls}">${seal(r.verdict)}<div><h2>${esc(r.verdict)}</h2><p>${esc(r.summary)}</p></div></section>
      <div class="result"><div>
        ${a.note ? `<div class="note"><span aria-hidden="true">ⓘ</span><span>${esc(a.note)}</span></div>` : ''}
        <section class="card"><p class="eyebrow">Claim checked (${esc(r.contentType)})</p><p class="claim">${highlight(r.claim, a.claimInfo)}</p>
          ${a.article ? `<p class="hint">From <a href="${esc(safeUrl(a.article.url))}" target="_blank" rel="noopener noreferrer">${esc(a.article.title || a.article.url)}</a></p>` : ''}
          ${a.otherClaims && a.otherClaims.length ? `<details><summary>${plural(a.otherClaims.length, 'other claim')} found in this article</summary><ul>${a.otherClaims.map(x => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}</section>
        ${mediaCard(a.media)}
        <section class="card"><h3>How this verdict was reached</h3><ol class="trace">${traceSteps(r).map(([t, d], i) => `<li><span class="n">${i + 1}</span><b>${esc(t)}</b>${d}</li>`).join('')}</ol></section>
        <section class="card"><h3>Sources</h3><p class="eyebrow">Each marker matches the evidence ID stored with this record.</p>
          ${ev.length ? groupBlock('Support the claim', 'd-sup', sup) + groupBlock('Partly support it', 'd-par', par) + groupBlock('Contradict it', 'd-con', con) + groupBlock(a.stanceMethod === 'llm' ? 'Related, but no verdict either way' : 'Retrieved, not assessed', 'd-ins', oth) + groupBlock('Copies of other items (not counted)', 'd-ins', dups) : '<p class="empty">No sources were retrieved for this claim.</p>'}</section>
      </div>
      <aside class="side" aria-label="Summary">
        <section class="card"><h3>Source balance</h3>
          <div class="bar" role="img" aria-label="${sup.length} supporting, ${par.length} partial, ${con.length} contradicting, ${oth.length} other sources"><i class="s" style="width:${pct(sup.length)}"></i><i class="p" style="width:${pct(par.length)}"></i><i class="c" style="width:${pct(con.length)}"></i><i class="o" style="width:${pct(oth.length)}"></i></div>
          <ul class="keys"><li><span class="dot d-sup"></span>Support<b>${sup.length}</b></li><li><span class="dot d-par"></span>Partial<b>${par.length}</b></li><li><span class="dot d-con"></span>Contradict<b>${con.length}</b></li><li><span class="dot d-ins"></span>Other<b>${oth.length}</b></li></ul>
          <p class="hint">${c.duplicates ? plural(c.duplicates, 'copy') + ' not counted. ' : ''}Counts use one vote per publisher.</p></section>
        <section class="card"><h3>Record</h3><dl class="facts"><dt>Checked</dt><dd>${esc(new Date(r.retrievedAt).toLocaleString())}</dd><dt>Compared by</dt><dd>${esc(a.stanceMethod === 'llm' ? (a.provider || 'language model') : 'not run')}</dd><dt>Record number</dt><dd>${esc(r.id)}</dd></dl></section>
        <div class="actions"><button class="btn small" id="print" type="button">Save as PDF</button><button class="btn small ghost" id="copy" type="button">Copy summary</button><button class="btn small ghost" id="del" type="button">Delete this record</button></div>
      </aside></div>`;
      app.querySelector('#print').onclick = () => window.print();
      app.querySelector('#copy').onclick = async ev2 => {
        const lines = [`${r.verdict}: ${r.claim}`, r.summary, '', ...live.map(e => `[${e.id}] ${e.publisher}, ${e.title} (${e.url})`)];
        try { await navigator.clipboard.writeText(lines.join('\n')); ev2.target.textContent = 'Copied'; } catch { ev2.target.textContent = 'Copy failed'; }
        setTimeout(() => { ev2.target.textContent = 'Copy summary'; }, 1800);
      };
      app.querySelector('#del').onclick = async () => { if (confirm('Delete this record? This cannot be undone.')) { await api(`/api/verifications/${encodeURIComponent(id)}`, { method: 'DELETE' }); location.hash = '#/history'; } };
      document.title = `${r.verdict}: ${r.claim.slice(0, 60)} · Claims to Citations`;
    } catch (ex) { app.innerHTML = `<a class="back" href="#/">← Check another claim</a><div class="error">${esc(ex.message)}</div>`; }
  }

  async function viewHistory() {
    app.innerHTML = '<h1 class="page-h">History</h1><p class="hint" style="margin:0">Checks made in this browser. Only you can see them.</p><div class="stats" id="stats"></div><input id="q" class="find" type="text" placeholder="Search your checks" aria-label="Search your checks" hidden><div id="list">Loading…</div>';
    try {
      const rows = await api('/api/history');
      const list = app.querySelector('#list'), stats = app.querySelector('#stats');
      let filter = null;
      const draw = () => {
        const counts = {}; rows.forEach(r => { counts[r.verdict] = (counts[r.verdict] || 0) + 1; });
        stats.innerHTML = rows.length ? Object.keys(VERDICT).map(v => `<button class="stat ${vInfo(v).cls}" data-v="${esc(v)}" aria-pressed="${filter === v}"><span class="dot" style="background:var(--vc)"></span><b>${counts[v] || 0}</b>${esc(v)}</button>`).join('') : '';
        const q = (app.querySelector('#q').value || '').toLowerCase();
        const shown = rows.filter(r => (!filter || r.verdict === filter) && (!q || r.claim.toLowerCase().includes(q)));
        list.innerHTML = shown.length ? shown.map(r => `<a class="hist ${vInfo(r.verdict).cls}" href="#/result/${r.id}"><span class="pill">${esc(r.verdict)}</span><span class="t">${esc(r.claim)}</span><span class="when">${esc(fmtDate(r.retrievedAt))}</span></a>`).join('') : `<p class="empty" style="padding:14px 4px">${rows.length ? 'No checks match.' : 'Nothing here yet. <a href="#/">Check your first claim</a>.'}</p>`;
      };
      const qi = app.querySelector('#q'); qi.hidden = rows.length < 4; qi.addEventListener('input', draw);
      stats.addEventListener('click', e => { const b = e.target.closest('.stat'); if (b) { filter = filter === b.dataset.v ? null : b.dataset.v; draw(); } });
      draw();
    } catch (ex) { app.querySelector('#list').innerHTML = `<div class="error">${esc(ex.message)}</div>`; }
  }

  /* ---------- router, theme, status ---------- */
  function route() {
    const h = location.hash || '#/';
    document.title = 'Claims to Citations';
    document.querySelectorAll('[data-nav]').forEach(a => { const on = (h === '#/' && a.dataset.nav === 'home') || (h.startsWith('#/history') && a.dataset.nav === 'history'); a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    const m = h.match(/^#\/result\/(\d+)$/);
    if (m) viewResult(m[1]); else if (h.startsWith('#/history')) viewHistory(); else viewHome();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);
  document.getElementById('theme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem('cv_theme', next); } catch { /* private mode */ }
  });
  fetch('/api/health').then(r => r.json()).then(j => {
    const s = document.getElementById('llm-status');
    s.textContent = j.llm && j.llm.status === 'ok' ? `Sources are compared using ${j.llm.provider}.` : 'No comparison service is configured. Add an API key to .env so sources can be compared; until then every result is Insufficient Evidence.';
  }).catch(() => {});
  route();
})();
