/* Communication logs: what this system received, sent and was asked over DICOM, in one window with a tab per kind. */
(function () {
  'use strict';

  const PAGE = 50;
  const TABS = [
    { type: 'RECEIVE', label: 'Receive Logs', empty: 'No images have been received yet.' },
    { type: 'TRANSMIT', label: 'Transmit Logs', empty: 'Nothing has been sent yet. DivPACS does not send images to other stations yet; sends will be listed here once it can.' },
    { type: 'REQUEST', label: 'Request Logs', empty: 'No requests yet. Connection tests (C-ECHO) sent or received are listed here.' },
    { type: 'ERROR', label: 'Error Logs', empty: 'No errors. Rejected associations and images that could not be stored are listed here.' },
  ];

  const fmtBytes = (n) => {
    if (!n) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
    return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
  };
  const fmtDuration = (ms) => {
    if (ms == null) return '';
    if (ms < 1000) return `${ms} ms`;
    const s = ms / 1000;
    return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
  };
  const partner = (e) => [e.remoteAe, e.remoteAddress].filter(Boolean).join(' @ ');

  const COLUMNS = {
    RECEIVE: [
      ['Time', (e, h) => h.formatDateTime(e.occurredAt)],
      ['Patient ID', (e) => e.patientId],
      ['Patient Name', (e) => (e.patientName || '').replace(/\^/g, ', ')],
      ['Accession', (e) => e.accession],
      ['Received From (AE @ address)', partner],
      ['DICOM Objects', (e) => e.objectCount],
      ['Size', (e) => fmtBytes(e.totalBytes)],
      ['Time Taken', (e) => fmtDuration(e.durationMs)],
      ['Notes', (e) => e.message],
    ],
    TRANSMIT: [
      ['Time', (e, h) => h.formatDateTime(e.occurredAt)],
      ['Patient ID', (e) => e.patientId],
      ['Patient Name', (e) => (e.patientName || '').replace(/\^/g, ', ')],
      ['Accession', (e) => e.accession],
      ['Sent To (AE @ address)', partner],
      ['DICOM Objects', (e) => e.objectCount],
      ['Size', (e) => fmtBytes(e.totalBytes)],
      ['Time Taken', (e) => fmtDuration(e.durationMs)],
      ['Result', (e) => (e.succeeded ? 'Sent' : 'Failed') + (e.message ? `: ${e.message}` : '')],
    ],
    REQUEST: [
      ['Time', (e, h) => h.formatDateTime(e.occurredAt)],
      ['Direction', (e) => (e.direction === 'IN' ? 'Received from' : 'Sent to')],
      ['AE Title @ address', partner],
      ['Request', (e) => e.operation],
      ['Patient ID', (e) => e.patientId],
      ['Accession', (e) => e.accession],
      ['Time Taken', (e) => fmtDuration(e.durationMs)],
      ['Result', (e) => e.message],
    ],
    ERROR: [
      ['Time', (e, h) => h.formatDateTime(e.occurredAt)],
      ['Direction', (e) => (e.direction === 'IN' ? 'From' : 'To')],
      ['AE Title @ address', partner],
      ['Operation', (e) => e.operation],
      ['Patient ID', (e) => e.patientId],
      ['Accession', (e) => e.accession],
      ['DICOM Objects', (e) => e.objectCount || ''],
      ['Time Taken', (e) => fmtDuration(e.durationMs)],
      ['Error', (e) => e.message],
    ],
  };

  let helpers = null;

  function init(deps) {
    helpers = deps;
  }

  function open(opener) {
    const kit = window.DivPACSForms.kit;
    const { el } = kit;
    let tab = TABS[0];
    let offset = 0;
    let q = '';
    let total = 0;
    let token = 0;

    const tabBar = el('div', { class: 'dn-tabs cl-tabs', role: 'tablist' });
    const search = el('input', { type: 'search', class: 'cl-search', placeholder: 'Search patient, accession, AE title, message', maxlength: '100', 'aria-label': 'Search the log' });
    const refreshBtn = el('button', { type: 'button', class: 'btn', text: 'Refresh' });
    const prevBtn = el('button', { type: 'button', class: 'btn', text: 'Previous' });
    const nextBtn = el('button', { type: 'button', class: 'btn', text: 'Next' });
    const closeBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Close' });
    const pageInfo = el('span', { class: 'cl-page', role: 'status' });
    const tableBox = el('div', { class: 'cl-table', role: 'tabpanel' });

    function renderTabs() {
      tabBar.replaceChildren(
        ...TABS.map((t) =>
          el('button', {
            type: 'button',
            role: 'tab',
            class: 'dn-tab cl-tab',
            'aria-selected': String(t === tab),
            text: t.label,
            onclick: () => {
              tab = t;
              offset = 0;
              renderTabs();
              load();
            },
          })
        )
      );
    }

    function renderTable(entries) {
      if (!entries.length) {
        tableBox.replaceChildren(el('p', { class: 'muted cl-empty', text: q ? 'No log entries match your search.' : tab.empty }));
        return;
      }
      const cols = COLUMNS[tab.type];
      tableBox.replaceChildren(
        el(
          'table',
          { class: 'user-table' },
          el('thead', {}, el('tr', {}, ...cols.map(([name]) => el('th', { text: name })))),
          el(
            'tbody',
            {},
            ...entries.map((e) =>
              el('tr', { class: e.succeeded ? '' : 'cl-failed' }, ...cols.map(([, get]) => el('td', { text: String(get(e, helpers) ?? '') })))
            )
          )
        )
      );
    }

    async function load() {
      const mine = ++token;
      tableBox.replaceChildren(el('p', { class: 'muted cl-empty', text: 'Loading...' }));
      try {
        const data = await kit.getJson(`/api/settings/logs/communication?type=${tab.type}&limit=${PAGE}&offset=${offset}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
        if (mine !== token) return;
        total = data.total;
        renderTable(data.entries);
        const from = total ? offset + 1 : 0;
        pageInfo.textContent = `${from}-${offset + data.entries.length} of ${total}`;
        prevBtn.disabled = offset === 0;
        nextBtn.disabled = offset + PAGE >= total;
      } catch (err) {
        if (mine === token) tableBox.replaceChildren(el('p', { class: 'form-alert', role: 'alert', text: err.message }));
      }
    }

    let timer = null;
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        q = search.value.trim();
        offset = 0;
        load();
      }, 300);
    });
    refreshBtn.addEventListener('click', load);
    prevBtn.addEventListener('click', () => {
      offset = Math.max(0, offset - PAGE);
      load();
    });
    nextBtn.addEventListener('click', () => {
      offset += PAGE;
      load();
    });

    const body = el(
      'div',
      { class: 'modal-body dn-body' },
      el('div', { class: 'modal-eyebrow', text: 'Logs' }),
      el('h2', { id: 'cl-title', text: 'Communication Logs' }),
      tabBar,
      el('div', { class: 'cl-tools' }, search, refreshBtn),
      tableBox,
      el('div', { class: 'dn-buttons' }, el('div', {}, prevBtn, nextBtn, pageInfo), el('div', {}, closeBtn))
    );
    const backdrop = el('div', { class: 'modal-backdrop' }, el('div', { class: 'modal dn-modal cl-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cl-title' }, body));

    function close() {
      clearTimeout(timer);
      token += 1;
      backdrop.remove();
      if (opener && document.contains(opener)) opener.focus();
    }
    closeBtn.addEventListener('click', close);
    backdrop.addEventListener('keydown', (e) => e.key === 'Escape' && close());
    backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());

    document.body.append(backdrop);
    renderTabs();
    load();
    search.focus();
  }

  window.DivPACSCommLogs = { init, open };
})();
