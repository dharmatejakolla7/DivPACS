/* DivPACS - Images screen: the DICOM study worklist, upload, order linking and the image viewer. */
(() => {
  'use strict';

  let helpers = null;
  let kit = null;
  const $ = (id) => document.getElementById(id);
  const mk = (...a) => kit.el(...a);

  const IMPLICIT_LE = '1.2.840.10008.1.2';
  const EXPLICIT_LE = '1.2.840.10008.1.2.1';
  const JPEG_BASELINE = '1.2.840.10008.1.2.4.50';

  let imagingFacilities = [];
  let timer = null;

  const size = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
  const fmtDate = (v) => (v ? helpers.formatDateTime(v) : '');
  const dob = (v) => (v ? String(v).slice(0, 10) : '');

  /* ---------- Worklist ---------- */

  async function load() {
    const params = new URLSearchParams();
    const q = $('image-search').value.trim();
    if (q) params.set('q', q);
    if ($('image-imaging-facility-filter').value) params.set('imagingFacilityId', $('image-imaging-facility-filter').value);
    if ($('image-modality').value) params.set('modality', $('image-modality').value);
    if ($('image-match').value) params.set('matchStatus', $('image-match').value);
    const data = await kit.getJson(`/api/images?${params}`);
    render(data);
  }

  function render(data) {
    const body = $('images-body');
    $('images-summary').textContent = `${data.total} stud${data.total === 1 ? 'y' : 'ies'} at the imaging facilities you can view.`;
    if (!data.studies.length) {
      body.replaceChildren(mk('p', { class: 'view-sub', text: 'No studies yet. Use "Upload images" to send DICOM files.' }));
      return;
    }
    const canEdit = helpers.hasPrivilege('IMAGES_EDIT');
    const canDelete = helpers.hasPrivilege('IMAGES_DELETE');
    const rows = data.studies.map((s) => {
      const actions = [mk('button', { type: 'button', class: 'btn btn-primary', text: 'Open', onclick: () => openViewer(s.id) })];
      if (canEdit && s.matchStatus === 'UNMATCHED') actions.push(mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Link to order', onclick: () => linkDialog(s) }));
      if (canDelete) actions.push(mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Delete', onclick: () => remove(s) }));
      return mk(
        'tr',
        null,
        mk('td', null, mk('strong', { text: `${s.lastName || s.dicomPatientName || 'Unknown'}${s.firstName ? `, ${s.firstName}` : ''}` }), mk('div', { class: 'field-hint', text: s.patientId ? `${s.patientId} · ${dob(s.dateOfBirth)}` : `DICOM ID ${s.dicomPatientId || '-'}` })),
        mk('td', { text: s.accessionNumber || '-' }),
        mk('td', { text: (s.modalities || '').replace(/\\/g, ', ') }),
        mk('td', { text: s.studyDescription || '-' }),
        mk('td', { text: s.studyDateTime ? fmtDate(s.studyDateTime) : '-' }),
        mk('td', { text: `${s.numberOfSeries} / ${s.numberOfInstances}` }),
        mk('td', { text: size(s.totalBytes) }),
        mk('td', null, mk('span', { class: `pill${s.matchStatus === 'MATCHED' ? '' : ' full'}`, text: s.matchStatus === 'MATCHED' ? 'Matched' : 'Unmatched' })),
        mk('td', { class: 'row-actions' }, actions)
      );
    });
    const head = ['Patient', 'Accession', 'Modality', 'Description', 'Study date', 'Series / images', 'Size', 'Order', ''];
    body.replaceChildren(
      mk('div', { class: 'table-wrap' }, mk('table', { class: 'user-table catalog-table' }, mk('thead', null, mk('tr', null, head.map((t) => mk('th', { text: t })))), mk('tbody', null, rows)))
    );
  }

  async function remove(s) {
    const ok = await kit.confirmDialog({ title: 'Delete this study?', message: `${s.studyDescription || 'This study'} and all ${s.numberOfInstances} of its images will be removed from DivPACS.`, confirmLabel: 'Delete study' });
    if (!ok) return;
    const res = await helpers.api(`/api/images/${s.id}`, { method: 'DELETE' });
    if (!res.ok) return helpers.toast('The study could not be deleted.');
    helpers.toast('Study deleted.');
    load();
  }

  async function linkDialog(s) {
    const text = window.prompt(`Enter the order id to link "${s.studyDescription || 'this study'}" to:`);
    if (!text) return;
    const res = await helpers.api(`/api/images/${s.id}/order`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId: Number(text) }) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      return helpers.toast(err.error?.message || 'The study could not be linked.');
    }
    helpers.toast('Study linked to the order.');
    load();
  }

  /* ---------- Upload ---------- */

  async function upload(files) {
    const imagingFacilityId = $('image-upload-imaging-facility').value || $('image-imaging-facility-filter').value;
    if (!imagingFacilityId) return helpers.toast('Choose an imaging facility to upload to.');
    let stored = 0;
    let dup = 0;
    const failed = [];
    for (let i = 0; i < files.length; i += 1) {
      $('images-summary').textContent = `Uploading ${i + 1} of ${files.length}…`;
      const res = await helpers.api(`/api/images/upload?imagingFacilityId=${encodeURIComponent(imagingFacilityId)}`, { method: 'POST', headers: { 'Content-Type': 'application/dicom' }, body: files[i] });
      const out = await res.json().catch(() => ({}));
      if (res.ok) out.status === 'duplicate' ? (dup += 1) : (stored += 1);
      else failed.push(`${files[i].name}: ${out.error?.message || res.status}`);
    }
    helpers.toast(`${stored} stored${dup ? `, ${dup} already there` : ''}${failed.length ? `, ${failed.length} failed (${failed[0]})` : ''}.`);
    load();
  }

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

  async function openViewer(id) {
    let data;
    try {
      data = await kit.getJson(`/api/images/${id}`);
    } catch (err) {
      return helpers.toast(err.message);
    }
    if (!window.dicomParser) return helpers.toast('The image viewer library did not load.');
    const { study, series } = data;
    const name = `${study.lastName || study.dicomPatientName || 'Unknown'}${study.firstName ? `, ${study.firstName}` : ''}`;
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
      overlay.remove();
    };
    const overlay = mk(
      'div',
      { class: 'vw-overlay', role: 'dialog', 'aria-label': 'Image viewer' },
      mk('div', { class: 'vw-banner' }, mk('strong', { text: name }), mk('span', { text: ` ${study.patientId || ''} ${study.sex || ''} ${dob(study.dateOfBirth)} · ${study.studyDescription || 'Study'} · ${(study.modalities || '').replace(/\\/g, ', ')} · Acc ${study.accessionNumber || '-'}` }), mk('button', { type: 'button', class: 'btn btn-ghost', text: 'Close', onclick: close })),
      mk('div', { class: 'vw-layout' }, thumbs, mk('div', { class: 'vw-main' }, mk('div', { class: 'vw-tools' }, tool('Invert', () => { st.invert = !st.invert; draw(); }), tool('Fit', () => { Object.assign(st, { zoom: 1, panX: 0, panY: 0 }); draw(); }), tool('Reset W/L', () => { if (img?.defC !== undefined) { st.center = img.defC; st.width = img.defW; draw(); } }), mk('span', { class: 'field-hint', text: 'Wheel: scroll · Left-drag: window/level · Right-drag: zoom · Middle-drag: pan · Esc: close' })), stage))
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
      if (e.key === 'Escape') return close();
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
      else msg.textContent = 'This study has no images.';
      canvas.focus();
    });
  }

  /* ---------- Screen ---------- */

  async function show() {
    try {
      if (!imagingFacilities.length) {
        imagingFacilities = (await kit.getJson('/api/images/imaging-facilities')).imagingFacilities;
        const opts = (all) => [...(all ? [mk('option', { value: '', text: 'All imaging facilities' })] : []), ...imagingFacilities.map((h) => mk('option', { value: String(h.id ?? h.imagingFacilityId), text: h.name ?? h.imagingFacilityName }))];
        $('image-imaging-facility-filter').replaceChildren(...opts(true));
        $('image-upload-imaging-facility').replaceChildren(...opts(false));
      }
      $('upload-images').hidden = !helpers.hasPrivilege('IMAGES_UPLOAD');
      await load();
      clearInterval(timer);
      timer = setInterval(() => {
        if ($('view-images').hidden) clearInterval(timer);
        else load().catch(() => undefined);
      }, 30000);
    } catch (err) {
      if (err.message === 'unauthenticated') return;
      $('images-body').replaceChildren(mk('div', { class: 'form-alert', role: 'alert', text: err.message }));
    }
  }

  function init(deps) {
    helpers = deps;
    kit = window.DivPACSForms.kit;
    let debounce = null;
    $('image-search').addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(() => load().catch(() => undefined), 300); });
    for (const id of ['image-imaging-facility-filter', 'image-modality', 'image-match']) $(id).addEventListener('change', () => load().catch(() => undefined));
    $('upload-images').addEventListener('click', () => $('image-files').click());
    $('image-files').addEventListener('change', async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      if (files.length) await upload(files);
    });
  }

  window.DivPACSImages = { init, show, openViewer };
})();
