/* Station List: the DICOM stations of one location, edited in a single window and saved together. */
(function () {
  'use strict';

  const STATUS = { none: 'UNKNOWN', ok: 'CONNECTED', failed: 'FAILED' };
  const BLANK = { name: '', aeTitle: '', host: '', port: '', modality: '', description: '', allowReceive: true, allowSend: false, isActive: true };
  const FIELDS = Object.keys(BLANK);

  function open(location, opener) {
    const kit = window.DivPACSForms.kit;
    const { el } = kit;
    const base = `/api/admin/locations/${location.id}/dicom-nodes`;

    let rows = []; // { id, data, status: { ok, message }|null, dirty }
    let removed = []; // ids waiting to be deleted on Apply
    let selected = null;
    let modalities = [];
    let newCount = 0;
    let busy = false;

    const statusOf = (r) => (!r.status ? STATUS.none : r.status.ok ? STATUS.ok : STATUS.failed);
    const isDirty = () => removed.length > 0 || rows.some((r) => r.dirty);

    /* ----- controls ----- */
    const name = kit.input('name', { maxlength: 100, autocomplete: 'off' });
    const ae = kit.input('aeTitle', { maxlength: 16, autocomplete: 'off', spellcheck: 'false' });
    const host = kit.input('host', { maxlength: 255, autocomplete: 'off', spellcheck: 'false' });
    const port = kit.input('port', { type: 'number', min: 1, max: 65535 });
    const modality = kit.select('modality', [], 'Not specified');
    const description = kit.input('description', { maxlength: 500, autocomplete: 'off' });
    const box = (key, label, disabled, title) => {
      const input = el('input', { type: 'checkbox', name: key, disabled, title });
      return { input, label: el('label', { class: 'dn-check', title }, input, el('span', { text: label })) };
    };
    const svcSend = box('allowSend', 'Send');
    const svcReceive = box('allowReceive', 'Receive');
    const svcQuery = box('query', 'Query', true, 'Not available yet');
    const svcWorklist = box('worklist', 'Worklist', true, 'Not available yet');
    const enabled = box('isActive', 'Enabled');
    const testBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Test Connection' });
    const testResult = el('div', { class: 'dn-test-result', role: 'status' });
    const formAlert = el('div', { class: 'form-alert', role: 'alert', hidden: true });

    const typeRadio = (label, checked) => {
      const input = el('input', { type: 'radio', name: 'stationType', checked, disabled: !checked });
      return el('label', { class: 'dn-check', title: checked ? '' : 'Not available yet' }, input, el('span', { text: label }));
    };

    const panel = (title, ...children) => el('fieldset', { class: 'dn-box' }, el('legend', { text: title }), ...children);
    const form = el(
      'div',
      { class: 'dn-form' },
      el(
        'div',
        { class: 'dn-col' },
        kit.field('Station', name, { required: true }),
        kit.field('AE Title', ae, { required: true }),
        kit.field('IP Address / Host', host),
        kit.field('Port', port),
        kit.field('Modality', modality),
        kit.field('Description', description)
      ),
      el(
        'div',
        { class: 'dn-col' },
        el('div', { class: 'dn-test' }, testBtn, testResult),
        panel('Station Type', typeRadio('DICOM', true), typeRadio('DICOMweb', false), typeRadio('Replication', false)),
        panel('Services', el('div', { class: 'dn-services' }, svcSend.label, svcQuery.label, svcReceive.label, svcWorklist.label)),
        enabled.label
      )
    );

    /* ----- grid ----- */
    const tbody = el('tbody');
    const grid = el(
      'div',
      { class: 'dn-grid' },
      el(
        'table',
        { class: 'user-table', role: 'grid' },
        el('thead', {}, el('tr', {}, ['Name', 'AE Title', 'Port', 'IP Address', 'Station Type', 'Connection Status'].map((h) => el('th', { text: h })))),
        tbody
      )
    );

    function renderGrid() {
      const empty = rows.length ? [] : [el('tr', {}, el('td', { colspan: '6', class: 'muted', text: 'No stations yet. Choose New Station to add one.' }))];
      tbody.replaceChildren(
        ...rows.map((r) =>
          el(
            'tr',
            { class: `${r === selected ? 'dn-selected' : ''}${r.data.isActive ? '' : ' dn-off'}`, tabindex: '0', 'aria-selected': r === selected ? 'true' : 'false', onclick: () => select(r), onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), select(r)) },
            el('td', { text: r.data.name }),
            el('td', { text: r.data.aeTitle }),
            el('td', { text: String(r.data.port ?? '') }),
            el('td', { text: r.data.host || '' }),
            el('td', { text: 'Dicom' }),
            el('td', { title: r.status?.message || '', class: r.status ? (r.status.ok ? 'dn-ok' : 'dn-bad') : '', text: statusOf(r) })
          )
        ),
        ...empty
      );
      deleteBtn.disabled = !selected || busy;
      applyBtn.disabled = !isDirty() || busy;
      okBtn.disabled = busy;
      form.classList.toggle('dn-disabled', !selected);
      for (const c of form.querySelectorAll('input, select, button')) if (!['query', 'worklist', 'stationType'].includes(c.name)) c.disabled = !selected || busy;
    }

    /* ----- selected station <-> form ----- */
    function clearErrors() {
      formAlert.hidden = true;
      for (const x of form.querySelectorAll('.field-error')) {
        x.hidden = true;
        x.textContent = '';
      }
    }

    function showErrors(fields, fallback) {
      clearErrors();
      let general = fallback || '';
      for (const [key, msg] of Object.entries(fields || {})) {
        const slot = form.querySelector(`[data-field="${key}"] .field-error`);
        if (slot) {
          slot.textContent = msg;
          slot.hidden = false;
        } else general = msg;
      }
      if (general) {
        formAlert.textContent = general;
        formAlert.hidden = false;
      }
    }

    function select(r) {
      selected = r;
      clearErrors();
      testResult.textContent = r?.status ? r.status.message : '';
      testResult.className = `dn-test-result ${r?.status ? (r.status.ok ? 'dn-ok' : 'dn-bad') : ''}`;
      const d = r ? r.data : BLANK;
      name.value = d.name;
      ae.value = d.aeTitle;
      host.value = d.host || '';
      port.value = d.port ?? '';
      modality.value = d.modality || '';
      description.value = d.description || '';
      svcSend.input.checked = d.allowSend;
      svcReceive.input.checked = d.allowReceive;
      enabled.input.checked = d.isActive;
      renderGrid();
    }

    function readForm() {
      if (!selected) return;
      const d = selected.data;
      const before = JSON.stringify(d);
      Object.assign(d, {
        name: name.value,
        aeTitle: ae.value,
        host: host.value,
        port: port.value,
        modality: modality.value,
        description: description.value,
        allowSend: svcSend.input.checked,
        allowReceive: svcReceive.input.checked,
        isActive: enabled.input.checked,
      });
      if (JSON.stringify(d) === before) return;
      selected.dirty = true;
      // The earlier connection result belongs to the earlier address.
      if (['aeTitle', 'host', 'port'].some((k) => JSON.parse(before)[k] !== d[k])) {
        selected.status = null;
        testResult.textContent = '';
      }
      renderGrid();
    }
    form.addEventListener('input', readForm);
    form.addEventListener('change', readForm);

    /* ----- actions ----- */
    function addStation() {
      readForm();
      newCount += 1;
      const r = { id: null, data: { ...BLANK, name: `New Station ${newCount}` }, status: null, dirty: true };
      rows.push(r);
      select(r);
      name.focus();
      name.select();
    }

    function deleteStation() {
      if (!selected) return;
      if (selected.id) removed.push(selected.id);
      const i = rows.indexOf(selected);
      rows.splice(i, 1);
      select(rows[Math.min(i, rows.length - 1)] || null);
    }

    async function testConnection() {
      readForm();
      const r = selected;
      testBtn.disabled = true;
      testBtn.textContent = 'Testing…';
      testResult.className = 'dn-test-result';
      testResult.textContent = 'Connecting…';
      try {
        const d = r.data;
        const result = await kit.sendJson('POST', `${base}/test`, { id: r.id, host: d.host, port: d.port, aeTitle: d.aeTitle });
        r.status = { ok: result.ok, message: result.message };
        clearErrors();
      } catch (err) {
        if (r === selected) showErrors(err.fields, err.message);
        r.status = null;
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = 'Test Connection';
        if (r === selected) {
          testResult.textContent = r.status ? r.status.message : '';
          testResult.className = `dn-test-result ${r.status ? (r.status.ok ? 'dn-ok' : 'dn-bad') : ''}`;
        }
        renderGrid();
      }
    }

    const payload = (d) => ({ ...d, port: d.port === '' ? null : Number(d.port) });

    /** Saves every change. Stops at the first station the server refuses and shows why. Returns true when all is saved. */
    async function apply() {
      readForm();
      busy = true;
      renderGrid();
      try {
        while (removed.length) {
          await kit.sendJson('DELETE', `/api/admin/dicom-nodes/${removed[0]}`);
          removed.shift();
        }
        for (const r of rows.filter((x) => x.dirty)) {
          let node;
          try {
            ({ node } = r.id ? await kit.sendJson('PUT', `/api/admin/dicom-nodes/${r.id}`, payload(r.data)) : await kit.sendJson('POST', base, payload(r.data)));
          } catch (err) {
            select(r);
            showErrors(err.fields, err.message);
            return false;
          }
          r.id = node.id;
          r.dirty = false;
        }
        return true;
      } catch (err) {
        showErrors(null, err.message);
        return false;
      } finally {
        busy = false;
        renderGrid();
      }
    }

    async function ok() {
      if (isDirty() && !(await apply())) return;
      close();
    }

    async function cancel() {
      readForm();
      if (isDirty() && !(await kit.confirmDialog({ title: 'Discard changes?', message: 'The changes to these stations have not been saved.', confirmLabel: 'Discard changes' }))) return;
      close();
    }

    /* ----- window ----- */
    const newBtn = el('button', { type: 'button', class: 'btn btn-ghost', text: 'New Station', onclick: addStation });
    const deleteBtn = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Delete', onclick: deleteStation });
    const okBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'OK', onclick: ok });
    const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: cancel });
    const applyBtn = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Apply', onclick: apply });
    testBtn.addEventListener('click', testConnection);

    const body = el(
      'div',
      { class: 'modal-body dn-body' },
      el('div', { class: 'modal-eyebrow', text: location.name }),
      el('h2', { id: 'dn-title', text: 'Station List' }),
      el('div', { class: 'dn-tabs', role: 'tablist' }, el('button', { type: 'button', role: 'tab', class: 'dn-tab', 'aria-selected': 'true', text: 'General Service' })),
      form,
      formAlert,
      grid,
      el('div', { class: 'dn-buttons' }, el('div', {}, newBtn, deleteBtn), el('div', {}, okBtn, cancelBtn, applyBtn))
    );
    const backdrop = el('div', { class: 'modal-backdrop' }, el('div', { class: 'modal dn-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dn-title' }, body));

    function close() {
      backdrop.remove();
      if (opener && document.contains(opener)) opener.focus();
    }
    backdrop.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !busy) cancel();
    });

    document.body.append(backdrop);
    renderGrid();
    Promise.all([kit.getJson(base), kit.getJson('/api/admin/modalities')])
      .then(([{ nodes }, { modalities: list }]) => {
        modalities = list;
        modality.replaceChildren(el('option', { value: '', text: 'Not specified' }), ...modalities.map((m) => el('option', { value: m.code, text: `${m.code} - ${m.name}` })));
        rows = nodes.map((n) => ({
          id: n.id,
          data: { name: n.name, aeTitle: n.aeTitle, host: n.host || '', port: n.port ?? '', modality: n.modality || '', description: n.description || '', allowReceive: n.allowReceive, allowSend: n.allowSend, isActive: n.isActive },
          status: n.lastVerifyOk === null || n.lastVerifyOk === undefined ? null : { ok: n.lastVerifyOk, message: n.lastVerifyMessage || '' },
          dirty: false,
        }));
        select(rows[0] || null);
      })
      .catch((err) => showErrors(null, err.message));
    newBtn.focus();
  }

  window.DivPACSDicomNodes = { open };
})();
