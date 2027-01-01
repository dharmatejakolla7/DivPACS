/* DivPACS - DICOM image viewer, opened from an order on the Orders screen. */
(() => {
  'use strict';

  let helpers = null;
  let kit = null;
  const mk = (...a) => kit.el(...a);

  const IMPLICIT_LE = '1.2.840.10008.1.2';
  const EXPLICIT_LE = '1.2.840.10008.1.2.1';
  const JPEG_BASELINE = '1.2.840.10008.1.2.4.50';

  const dob = (v) => (v ? String(v).slice(0, 10) : '');

  /* ---------- Viewer ---------- */

  async function decode(buf) {
    const ds = window.dicomParser.parseDicom(new Uint8Array(buf));
    const ts = ds.string('x00020010') || IMPLICIT_LE;
    const w = ds.uint16('x00280011');
    const h = ds.uint16('x00280010');
    const el = ds.elements.x7fe00010;
    if (!el || !w || !h) throw new Error('This object has no image data.');
    const img = { w, h, photo: (ds.string('x00280004') || 'MONOCHROME2').trim(), slope: parseFloat(ds.string('x00281053')) || 1, intercept: parseFloat(ds.string('x00281052')) || 0 };
    if (ts === JPEG_BASELINE) {
      const bytes = window.dicomParser.readEncapsulatedPixelDataFromFragments(ds, el, 0, el.fragments ? el.fragments.length : 1);
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      Object.assign(img, { bitmap: bmp, w: bmp.width, h: bmp.height, rgb: true });
      return img;
    }
    if (ts !== IMPLICIT_LE && ts !== EXPLICIT_LE) throw new Error(`Transfer syntax ${ts} cannot be displayed yet.`);
    const bits = ds.uint16('x00280100');
    const signed = ds.uint16('x00280103') === 1;
    const spp = ds.uint16('x00280002') || 1;
    const planar = ds.uint16('x00280006') || 0;
    const off = ds.byteArray.byteOffset + el.dataOffset;
    if (spp === 3) {
      const n = w * h;
      const src = new Uint8Array(ds.byteArray.buffer, off, n * 3);
      const rgba = new Uint8ClampedArray(n * 4);
      for (let i = 0; i < n; i += 1) {
        rgba[i * 4] = planar ? src[i] : src[i * 3];
        rgba[i * 4 + 1] = planar ? src[i + n] : src[i * 3 + 1];
        rgba[i * 4 + 2] = planar ? src[i + 2 * n] : src[i * 3 + 2];
        rgba[i * 4 + 3] = 255;
      }
      return Object.assign(img, { rgba, rgb: true });
    }
    const slice = ds.byteArray.buffer.slice(off, off + w * h * (bits === 8 ? 1 : 2));
    img.gray = bits === 8 ? (signed ? new Int8Array(slice) : new Uint8Array(slice)) : signed ? new Int16Array(slice) : new Uint16Array(slice);
    const wc = parseFloat((ds.string('x00281050') || '').split('\\')[0]);
    const ww = parseFloat((ds.string('x00281051') || '').split('\\')[0]);
    if (wc && ww) Object.assign(img, { center: wc, width: ww });
    else {
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < img.gray.length; i += 1) {
        const v = img.gray[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      img.center = ((lo + hi) / 2) * img.slope + img.intercept;
      img.width = Math.max(1, (hi - lo) * img.slope);
    }
    return img;
  }

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

  /* ---------- Report templates (structured radiology report) ---------- */

  const TEMPLATES = {
    general: { label: 'General', technique: '', findings: '' },
    xray: { label: 'X-ray (CR/DX)', technique: 'Frontal and lateral views were obtained.', findings: 'Lungs:\nPleura:\nHeart and mediastinum:\nBones and soft tissues:\n' },
    ct: { label: 'CT', technique: 'Axial images were acquired. Coronal and sagittal reformats were reviewed. Contrast: none / IV / oral.', findings: '' },
    mr: { label: 'MRI', technique: 'Multiplanar, multisequence MR images were obtained. Contrast: none / IV.', findings: '' },
    us: { label: 'Ultrasound', technique: 'Real-time grayscale and Doppler imaging was performed.', findings: '' },
    mammo: { label: 'Mammography', technique: 'Bilateral CC and MLO views were obtained.', findings: 'Breast composition:\nMasses:\nCalcifications:\nAsymmetry / distortion:\n' },
  };
  const MODALITY_TEMPLATE = { CR: 'xray', DX: 'xray', CT: 'ct', MR: 'mr', US: 'us', MG: 'mammo' };

  /** Headings used by radiology departments: Exam, History, Comparison, Technique, Findings, Impression. */
  function buildTemplate(key, ctx) {
    const tpl = TEMPLATES[key] || TEMPLATES.general;
    const s = ctx.study || {};
    const lines = [
      `EXAM: ${s.studyDescription || 'Imaging study'}`,
      `PATIENT: ${ctx.name || ''}  ID: ${s.patientId || ''}  ACCESSION: ${s.accessionNumber || ''}`,
      '',
      'CLINICAL HISTORY / INDICATION:',
      '',
      '',
      'COMPARISON:',
      'None available.',
      '',
      'TECHNIQUE:',
      tpl.technique,
      '',
      'FINDINGS:',
      tpl.findings,
      '',
      'IMPRESSION:',
      '1. ',
    ];
    return lines.join('\n');
  }

  const caretAfterFindings = (value) => {
    const i = value.indexOf('FINDINGS:\n');
    return i < 0 ? value.length : i + 'FINDINGS:\n'.length;
  };

  /** A saved report on a clean page, centred over the viewer. */
  function showReport(r, ctx) {
    const s = ctx.study || {};
    const row = (k, v) => mk('div', { class: 'rp-meta' }, mk('span', { text: k }), mk('strong', { text: v || '-' }));
    const when = r.dateTime ? new Date(r.dateTime).toLocaleString() : '';
    const pdfUrl = ctx.orderId ? `/api/orders/${encodeURIComponent(ctx.orderId)}/results/${encodeURIComponent(r.id)}/pdf` : '';
    const statusName = r.statusName || r.status;
    const page = mk('div', { class: 'rp-page' }, mk('h2', { text: 'Radiology Report' }), mk('div', { class: 'rp-grid' }, row('Patient', ctx.name), row('Patient ID', s.patientId), row('Sex / DOB', `${s.sex || ''} ${dob(s.dateOfBirth)}`.trim()), row('Accession', s.accessionNumber), row('Exam', s.studyDescription), row('Status', r.statusName || r.status), row('Reported by', r.physician), row('Date', when)), r.format === 'PDF' && pdfUrl ? mk('iframe', { class: 'rp-pdf', src: pdfUrl, title: 'Report PDF' }) : mk('pre', { class: 'rp-text', text: r.text || '' }));
    const closeModal = () => {
      document.removeEventListener('keydown', onEsc, true);
      modal.remove();
    };
    const onEsc = (e) => {
      if (e.key !== 'Escape' || [...document.querySelectorAll('.vw-modal')].pop() !== modal) return;
      e.stopImmediatePropagation();
      closeModal();
    };
    const print = () => {
      const frame = mk('iframe', { class: 'rp-print-frame' });
      document.body.append(frame);
      const d = frame.contentDocument;
      d.open();
      d.write('<!doctype html><title>Report</title><style>body{font:14px/1.5 Georgia,serif;margin:32px}h2{margin:0 0 12px}.rp-grid{display:grid;grid-template-columns:1fr 1fr;gap:4px 24px;margin-bottom:16px}pre{white-space:pre-wrap;font:inherit}.rp-meta span{color:#555;margin-right:6px}</style><body></body>');
      d.body.append(page.cloneNode(true));
      d.close();
      frame.contentWindow.focus();
      frame.contentWindow.print();
      setTimeout(() => frame.remove(), 1000);
    };
    const modal = mk('div', { class: 'vw-modal', role: 'dialog', 'aria-label': 'Report', onclick: (e) => { if (e.target === modal) closeModal(); } }, mk('div', { class: 'vw-modal-box' }, mk('div', { class: `vw-modal-head rp-${String(r.status || '').toLowerCase()}` }, mk('strong', { text: `${statusName} report` }), mk('span', { text: when })), page, mk('div', { class: 'vw-modal-bar' }, r.format === 'PDF' && pdfUrl ? mk('a', { class: 'btn btn-ghost', href: `${pdfUrl}?download=1`, text: 'Download PDF' }) : mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Print', onclick: print }), mk('button', { type: 'button', class: 'btn btn-primary', text: 'Close', onclick: closeModal }))));
    document.addEventListener('keydown', onEsc, true);
    document.body.append(modal);
  }

  /** The reporting panel: typed or dictated text, saved to the order's results as preliminary or final. */
  function reportPanel(ctx) {
    const perms = ctx.permissions || {};
    const canWrite = Boolean(perms.addResults);
    const text = mk('textarea', { class: 'vw-rp-text', placeholder: canWrite ? 'Type or dictate the report...' : '', rows: '16', readonly: canWrite ? null : 'readonly' });
    const status = mk('div', { class: 'field-hint vw-rp-status' });
    const list = mk('div', { class: 'vw-rp-list' });
    const panel = mk('aside', { class: 'vw-report' }, mk('div', { class: 'vw-rp-head', text: 'Report' }));
    let recognition = null;
    let listening = false;
    let dirty = false;
    let baseText = '';

    const renderList = (results) => {
      list.replaceChildren(
        ...results.map((r) =>
          mk('button', { type: 'button', class: 'vw-rp-item', title: 'Open report', onclick: () => showReport(r, ctx) }, mk('strong', { text: `${r.statusName || r.status} report` }), mk('span', { text: ` - ${r.physician || r.sendingApplication || ''}` }), mk('div', { class: 'field-hint', text: r.dateTime ? new Date(r.dateTime).toLocaleString() : '' }))
        )
      );
    };
    const load = async () => {
      if (!perms.viewResults) return;
      try {
        const { results } = await kit.getJson(`/api/orders/${ctx.orderId}/results`);
        renderList(results);
      } catch (err) {
        status.textContent = err.message;
      }
    };
    const save = async (final) => {
      if (final && !window.confirm('Sign this report as final? It is then stored as the order result.')) return;
      status.textContent = 'Saving...';
      try {
        const { result } = await kit.sendJson('POST', `/api/orders/${ctx.orderId}/results`, { text: text.value, final });
        dirty = false;
        status.textContent = `Saved as ${result.statusName}.`;
        if (final) text.value = '';
        await load();
      } catch (err) {
        status.textContent = err.fields?.text || err.message;
      }
    };
    const stop = () => {
      if (recognition) {
        recognition.onend = null;
        try { recognition.stop(); } catch (e) { /* already stopped */ }
      }
      recognition = null;
      listening = false;
      mic.textContent = 'Dictate';
      mic.classList.remove('active');
    };
    const start = () => {
      recognition = new SpeechRec();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = navigator.language || 'en-US';
      if (!text.value.trim()) {
        text.value = buildTemplate(tplSelect.value, ctx);
        text.setSelectionRange(caretAfterFindings(text.value), caretAfterFindings(text.value));
      }
      const pos = text.selectionStart ?? text.value.length;
      baseText = text.value.slice(0, pos);
      const afterText = text.value.slice(text.selectionEnd ?? pos);
      recognition.onresult = (e) => {
        let finals = '';
        let interim = '';
        for (let i = 0; i < e.results.length; i += 1) (e.results[i].isFinal ? (finals += e.results[i][0].transcript) : (interim += e.results[i][0].transcript));
        const spoken = (finals + interim).trim();
        const spaced = baseText + (baseText && spoken && !/\s$/.test(baseText) ? ' ' : '') + spoken;
        text.value = spaced + afterText;
        text.setSelectionRange(spaced.length, spaced.length);
        dirty = true;
      };
      recognition.onerror = (e) => { status.textContent = e.error === 'not-allowed' ? 'Microphone access was blocked.' : `Dictation stopped: ${e.error}`; stop(); };
      recognition.onend = () => { if (listening) start(); };
      listening = true;
      mic.textContent = 'Stop dictation';
      mic.classList.add('active');
      recognition.start();
    };
    const mic = mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Dictate', onclick: () => (listening ? stop() : start()) });
    text.addEventListener('input', () => { dirty = true; });
    const defaultKey = MODALITY_TEMPLATE[String(ctx.study?.modalities || '').split('\\')[0]] || 'general';
    const tplSelect = mk('select', { class: 'vw-rp-tpl', 'aria-label': 'Report template' }, Object.entries(TEMPLATES).map(([k, v]) => mk('option', { value: k, text: v.label, selected: k === defaultKey ? 'selected' : null })));
    const applyTemplate = () => {
      if (text.value.trim() && !window.confirm('Replace the current report text with the template?')) return;
      text.value = buildTemplate(tplSelect.value, ctx);
      dirty = false;
      text.focus();
      text.setSelectionRange(caretAfterFindings(text.value), caretAfterFindings(text.value));
    };

    if (canWrite) {
      if (canWrite && !text.value) text.value = buildTemplate(defaultKey, ctx);
      panel.append(mk('div', { class: 'vw-rp-bar' }, tplSelect, mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Apply template', onclick: applyTemplate })), text);
      const bar = mk('div', { class: 'vw-rp-bar' });
      if (SpeechRec) bar.append(mic);
      bar.append(mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Save draft', onclick: () => save(false) }), mk('button', { type: 'button', class: 'btn btn-primary', text: 'Sign final', onclick: () => save(true) }));
      panel.append(bar);
      if (!SpeechRec) status.textContent = 'Dictation needs Chrome or Edge on https or localhost. You can still type the report.';
    }
    panel.append(status, list);
    if (!canWrite && !perms.viewResults) panel.append(mk('div', { class: 'field-hint', text: 'You do not have access to reports for this order.' }));
    load();
    return { panel, stop, isDirty: () => dirty && Boolean(text.value.trim()) };
  }

  /** Opens the viewer for an order. ctx.series may be empty: the viewer then opens blank. */
  async function launch(ctx) {
    if (!window.dicomParser) return helpers.toast('The image viewer library did not load.');
    const { series } = ctx;
    const study = ctx.study;
    const name = ctx.name;
    const report = ctx.orderId ? reportPanel(ctx) : null;
    const st = { center: 0, width: 1, invert: false, zoom: 1, panX: 0, panY: 0 };
    const cache = new Map();
    let stack = [];
    let idx = 0;
    let img = null;

    const canvas = mk('canvas', { class: 'vw-canvas', tabindex: '0' });
    const tl = mk('div', { class: 'vw-ov vw-tl' });
    const br = mk('div', { class: 'vw-ov vw-br' });
    const msg = mk('div', { class: 'vw-msg' });
    const stage = mk('div', { class: 'vw-stage' }, canvas, tl, br, msg);
    const thumbs = mk('div', { class: 'vw-series' }, series.map((s, i) => mk('button', { type: 'button', class: 'vw-thumb', 'data-i': String(i), onclick: () => pick(i) }, mk('strong', { text: `${s.modality || ''} ${s.seriesNumber ?? ''}` }), mk('div', { class: 'field-hint', text: s.seriesDescription || s.bodyPart || '' }), mk('div', { class: 'field-hint', text: `${s.instances.length} img` }))));
    const tool = (label, fn) => mk('button', { type: 'button', class: 'btn btn-ghost', text: label, onclick: fn });
    const close = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('keydown', onKey);
      if (report) report.stop();
      overlay.remove();
    };
    const tryClose = () => {
      if (report?.isDirty() && !window.confirm('The report has not been saved. Close the viewer anyway?')) return;
      close();
    };
    const overlay = mk(
      'div',
      { class: 'vw-overlay', role: 'dialog', 'aria-label': 'Image viewer' },
      mk('div', { class: 'vw-banner' }, mk('strong', { text: name }), mk('span', { text: ` ${study.patientId || ''} ${study.sex || ''} ${dob(study.dateOfBirth)} · ${study.studyDescription || 'Order'} · ${(study.modalities || '').replace(/\\/g, ', ')} · Acc ${study.accessionNumber || '-'}` }), mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Close', onclick: tryClose })),
      mk('div', { class: 'vw-layout' }, series.length ? thumbs : '', mk('div', { class: 'vw-main' }, mk('div', { class: 'vw-tools' }, tool('Invert', () => { st.invert = !st.invert; draw(); }), tool('Fit', () => { Object.assign(st, { zoom: 1, panX: 0, panY: 0 }); draw(); }), tool('Reset W/L', () => { if (img?.defC !== undefined) { st.center = img.defC; st.width = img.defW; draw(); } }), mk('span', { class: 'field-hint', text: 'Wheel: scroll · Left-drag: window/level · Right-drag: zoom · Middle-drag: pan · Esc: close' })), stage), report ? report.panel : '')
    );
    document.body.append(overlay);

    const fit = () => {
      const r = stage.getBoundingClientRect();
      canvas.width = Math.max(100, r.width);
      canvas.height = Math.max(100, r.height);
    };
    const loadImage = async (i) => {
      const inst = stack[i];
      if (!cache.has(inst.id)) {
        cache.set(
          inst.id,
          helpers.api(`/api/images/instances/${inst.id}/file`).then(async (res) => {
            if (!res.ok) throw new Error('This image could not be loaded.');
            return decode(await res.arrayBuffer());
          })
        );
      }
      try {
        return await cache.get(inst.id);
      } catch (err) {
        cache.delete(inst.id);
        throw err;
      }
    };
    const show = async (i) => {
      idx = Math.max(0, Math.min(stack.length - 1, i));
      msg.textContent = '';
      try {
        const loaded = await loadImage(idx);
        if (idx !== Math.max(0, Math.min(stack.length - 1, i))) return;
        img = loaded;
        if (loaded.center !== undefined && loaded.defC === undefined) Object.assign(loaded, { defC: loaded.center, defW: loaded.width });
        if (loaded.center !== undefined && st.width === 1) Object.assign(st, { center: loaded.center, width: loaded.width });
        draw();
        [idx + 1, idx + 2].filter((n) => n < stack.length).forEach((n) => loadImage(n).catch(() => undefined));
      } catch (err) {
        img = null;
        draw();
        msg.textContent = err.message;
      }
    };
    function draw() {
      const c = canvas.getContext('2d');
      c.fillStyle = '#000';
      c.fillRect(0, 0, canvas.width, canvas.height);
      tl.replaceChildren(mk('div', { text: name }), mk('div', { text: study.patientId || '' }), mk('div', { text: study.studyDescription || '' }));
      br.replaceChildren(mk('div', { text: `Image ${stack.length ? idx + 1 : 0} / ${stack.length}` }), img?.center !== undefined ? mk('div', { text: `W ${Math.round(st.width)} L ${Math.round(st.center)}` }) : mk('span'), mk('div', { text: `Zoom ${Math.round(st.zoom * 100)}%` }));
      if (!img) return;
      const off = document.createElement('canvas');
      off.width = img.w;
      off.height = img.h;
      const oc = off.getContext('2d');
      if (img.bitmap) oc.drawImage(img.bitmap, 0, 0);
      else {
        const out = oc.createImageData(img.w, img.h);
        const d = out.data;
        if (img.rgba) d.set(img.rgba);
        else {
          const lo = st.center - st.width / 2;
          const inv = st.invert !== (img.photo === 'MONOCHROME1');
          for (let i = 0; i < img.w * img.h; i += 1) {
            let v = ((img.gray[i] * img.slope + img.intercept - lo) / st.width) * 255;
            v = v < 0 ? 0 : v > 255 ? 255 : v;
            if (inv) v = 255 - v;
            d[i * 4] = v;
            d[i * 4 + 1] = v;
            d[i * 4 + 2] = v;
            d[i * 4 + 3] = 255;
          }
        }
        oc.putImageData(out, 0, 0);
      }
      const s = Math.min(canvas.width / img.w, canvas.height / img.h) * st.zoom;
      c.imageSmoothingEnabled = s < 1;
      if (img.rgb && st.invert) c.filter = 'invert(1)';
      c.drawImage(off, canvas.width / 2 - (img.w * s) / 2 + st.panX, canvas.height / 2 - (img.h * s) / 2 + st.panY, img.w * s, img.h * s);
      c.filter = 'none';
    }
    function pick(i) {
      stack = series[i].instances;
      thumbs.querySelectorAll('.vw-thumb').forEach((b) => b.classList.toggle('active', Number(b.dataset.i) === i));
      Object.assign(st, { zoom: 1, panX: 0, panY: 0, center: 0, width: 1 });
      if (stack.length) show(0);
      else {
        img = null;
        draw();
        msg.textContent = 'This series has no images.';
      }
    }

    let drag = null;
    const onMove = (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (drag.b === 0 && img?.center !== undefined) {
        const k = img.width / 400 || 1;
        st.width = Math.max(1, st.width + dx * k);
        st.center += dy * k;
      } else if (drag.b === 2) st.zoom = Math.max(0.1, Math.min(20, st.zoom * (1 - dy / 200)));
      else if (drag.b === 1) {
        st.panX += dx;
        st.panY += dy;
      }
      draw();
    };
    const onUp = () => { drag = null; };
    const onResize = () => { fit(); draw(); };
    const onKey = (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Escape') return tryClose();
      const k = { ArrowDown: 1, ArrowRight: 1, PageDown: 1, ArrowUp: -1, ArrowLeft: -1, PageUp: -1 }[e.key];
      if (k) { e.preventDefault(); show(idx + k); } else if (e.key === 'Home') show(0); else if (e.key === 'End') show(stack.length - 1);
    };
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('mousedown', (e) => { drag = { b: e.button, x: e.clientX, y: e.clientY }; canvas.focus(); e.preventDefault(); });
    canvas.addEventListener('wheel', (e) => { e.preventDefault(); show(idx + (e.deltaY > 0 ? 1 : -1)); }, { passive: false });
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('resize', onResize);
    document.addEventListener('keydown', onKey);
    requestAnimationFrame(() => {
      fit();
      if (series.length) pick(0);
      else msg.textContent = ctx.emptyMessage || 'No images have been received for this order yet.';
      if (!report) canvas.focus();
    });
  }

  const ctxFromOrder = (order, series = []) => {
    const modalities = [...new Set(series.map((s) => s.modality).filter(Boolean))].join('\\') || order.modality || '';
    return {
      orderId: order.id,
      permissions: order.permissions,
      description: order.orderDescription || order.procedureDescription || '',
      name: order.patientName || 'Unknown',
      study: { patientId: order.patientId, sex: order.patientSex, dateOfBirth: order.patientDateOfBirth, studyDescription: order.orderDescription || order.procedureDescription, modalities, accessionNumber: order.accessionNumber },
      series,
    };
  };

  /** The order's reports in a centred list; each opens on a clean page. Used by the Result column of the Orders screen. */
  async function openReports(orderId) {
    let order;
    let results;
    try {
      ({ order } = await kit.getJson(`/api/orders/${encodeURIComponent(orderId)}`));
      ({ results } = await kit.getJson(`/api/orders/${encodeURIComponent(orderId)}/results`));
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast(err.message);
      return;
    }
    const ctx = ctxFromOrder(order);
    const closeList = () => {
      document.removeEventListener('keydown', onEsc, true);
      modal.remove();
    };
    const onEsc = (e) => {
      if (e.key !== 'Escape' || [...document.querySelectorAll('.vw-modal')].pop() !== modal) return;
      e.stopImmediatePropagation();
      closeList();
    };
    const items = results.length
      ? results.map((r) => mk('button', { type: 'button', class: `vw-rp-item rp-list-item rp-${String(r.status || '').toLowerCase()}`, onclick: () => showReport(r, ctx) }, mk('strong', { text: `${r.statusName || r.status} report` }), mk('span', { text: ` - ${r.physician || r.sendingApplication || ''}` }), mk('div', { class: 'field-hint', text: `${r.format === 'PDF' ? 'PDF' : 'Text'} - ${r.dateTime ? new Date(r.dateTime).toLocaleString() : ''}` })))
      : [mk('div', { class: 'field-hint', text: 'No report has been received for this order yet.' })];
    const modal = mk('div', { class: 'vw-modal', role: 'dialog', 'aria-label': 'Reports', onclick: (e) => { if (e.target === modal) closeList(); } }, mk('div', { class: 'vw-modal-box rp-list-box' }, mk('div', { class: 'vw-modal-head' }, mk('strong', { text: `Reports - ${order.accessionNumber}` }), mk('span', { text: [ctx.name, order.orderDescription].filter(Boolean).join(' - ') })), mk('div', { class: 'rp-list' }, items), mk('div', { class: 'vw-modal-bar' }, mk('button', { type: 'button', class: 'btn btn-primary', text: 'Close', onclick: closeList }))));
    document.addEventListener('keydown', onEsc, true);
    document.body.append(modal);
  }

  /** Opens the viewer on one study (its own patient banner, no report panel). */
  async function openViewer(id) {
    let data;
    try {
      data = await kit.getJson(`/api/images/${id}`);
    } catch (err) {
      return helpers.toast(err.message);
    }
    const { study, series } = data;
    return launch({ study, series, name: `${study.lastName || study.dicomPatientName || 'Unknown'}${study.firstName ? `, ${study.firstName}` : ''}` });
  }

  /* ---------- Order entry point ---------- */

  /**
   * Opens the viewer for the order: every study linked to it (blank when none), plus the reporting panel.
   */
  async function openForOrder(orderId) {
    try {
      const { order } = await kit.getJson(`/api/orders/${encodeURIComponent(orderId)}`);
      let series = [];
      if (helpers.hasPrivilege('IMAGES_VIEW')) {
        const { studies } = await kit.getJson(`/api/images?orderId=${encodeURIComponent(orderId)}&limit=50`);
        const loaded = await Promise.all(studies.map((s) => kit.getJson(`/api/images/${s.id}`)));
        series = loaded.flatMap((d) => d.series);
      }
      return launch(ctxFromOrder(order, series));
    } catch (err) {
      if (err.message !== 'unauthenticated') helpers.toast(err.message);
      return undefined;
    }
  }

  function init(deps) {
    helpers = deps;
    kit = window.DivPACSForms.kit;
  }

  window.DivPACSImages = { init, openForOrder, openViewer, openReports };
})();
