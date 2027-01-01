(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const MODULES = [
    { name: 'Patients', desc: 'Registration & records', route: '#/patients', requires: 'PATIENTS_ACCESS', icon: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6M17 11h6M20 8v6"/>' },
    { name: 'Orders', desc: 'Imaging & procedure orders', route: '#/orders', requires: 'ORDERS_ACCESS', icon: '<path d="M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1z"/><path d="M16 5h2a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2"/><path d="M8 11h8M8 15h5"/>' },
  ];

  let currentUser = null;
  let sessionExpiresAt = null;
  let lastFocused = null;

  const T = window.DivPACSTime;
  const dateFmt = { format: (v) => T.format(v, { dateStyle: 'full' }) };
  const dateTimeFmt = { format: (v) => T.formatDateTime(v) };
  const timeFmt = { format: (v) => T.format(v, { hour: '2-digit', minute: '2-digit' }) };

  function greeting(date = new Date()) {
    const h = date.getHours();
    if (h < 12) return 'Good morning';
    if (h < 17) return 'Good afternoon';
    return 'Good evening';
  }

  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  function formatUptime(seconds) {
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d) return `${d}d ${h}h ${m}m`;
    if (h) return `${h}h ${m}m`;
    return `${m}m ${seconds % 60}s`;
  }

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (el.hidden = true), 3200);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, { credentials: 'same-origin', ...options });
    if (res.status === 401) {
      window.location.replace('/');
      throw new Error('unauthenticated');
    }
    return res;
  }

  /* ---------- Header / user ---------- */

  function renderUser(user) {
    $('avatar').textContent = initials(user.displayName);
    $('user-name').textContent = user.displayName;
    $('user-role').textContent = user.role.name;
    $('dd-name').textContent = user.displayName;
    $('dd-username').textContent = `${user.username} · ${user.role.name}`;
    $('greeting').textContent = user.role.name;
    $('hero-name').textContent = `${greeting()}, ${user.displayName}`;
  }

  function tickClock() {
    const now = new Date();
    $('clock').textContent = dateTimeFmt.format(now);
    $('hero-day').textContent = timeFmt.format(now);
    $('hero-full').textContent = dateFmt.format(now);
  }

  /* ---------- Welcome popup ---------- */

  function openWelcome() {
    const user = currentUser;
    $('welcome-avatar').textContent = initials(user.displayName);
    $('welcome-greeting').textContent = `${greeting()}!`;
    $('welcome-title').textContent = `Welcome, ${user.displayName}`;
    $('welcome-text').textContent =
      `You're signed in to DivPACS as ${user.username}. Everything you need for today is one click away.`;

    const facts = [
      ['Role', user.role.name],
      ['Signed in', dateTimeFmt.format(new Date(user.lastLoginAt || Date.now()))],
      ['Previous sign-in', user.previousLoginAt ? dateTimeFmt.format(new Date(user.previousLoginAt)) : 'First sign-in'],
    ];
    const list = $('welcome-facts');
    list.replaceChildren(
      ...facts.map(([label, value]) => {
        const li = document.createElement('li');
        const span = document.createElement('span');
        const strong = document.createElement('strong');
        span.textContent = label;
        strong.textContent = value;
        li.append(span, strong);
        return li;
      })
    );

    const note = $('welcome-note');
    note.hidden = !user.mustChangePassword;
    note.textContent = user.mustChangePassword
      ? 'You are using a temporary password. Choose your own password with "Get started".'
      : '';
    $('welcome-close').textContent = user.mustChangePassword ? 'Get started: change password' : 'Get started';

    lastFocused = document.activeElement;
    $('welcome').hidden = false;
    $('welcome-close').focus();
  }

  function closeWelcome() {
    $('welcome').hidden = true;
    if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
    showUpdatePopupOrContinue();
  }

  function openChangePassword(forced = false) {
    window.DivPACSForms.openChangeOwnPassword({
      forced,
      onDone: () => {
        currentUser.mustChangePassword = false;
        toast('Your password was changed.');
      },
    });
  }

  $('welcome-close').addEventListener('click', closeWelcome);
  $('welcome').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeWelcome();
  });
  $('welcome').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWelcome();
    if (e.key === 'Tab') {
      e.preventDefault();
      $('welcome-close').focus();
    }
  });

  /* ---------- User dropdown ---------- */

  function setDropdown(open) {
    $('user-dropdown').hidden = !open;
    $('user-btn').setAttribute('aria-expanded', String(open));
  }

  $('user-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    setDropdown($('user-dropdown').hidden);
  });
  document.addEventListener('click', () => setDropdown(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      setDropdown(false);
      setSidebar(false);
    }
  });
  $('change-password').addEventListener('click', () => {
    setDropdown(false);
    openChangePassword(false);
  });
  $('show-welcome').addEventListener('click', () => {
    setDropdown(false);
    openWelcome();
  });
  $('logout').addEventListener('click', async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
    } finally {
      window.location.replace('/');
    }
  });

  /* ---------- Sidebar (mobile) ---------- */

  function setSidebar(open) {
    $('sidebar').classList.toggle('open', open);
    $('scrim').hidden = !open;
    $('menu-btn').setAttribute('aria-expanded', String(open));
  }

  $('menu-btn').addEventListener('click', () => setSidebar(!$('sidebar').classList.contains('open')));
  $('scrim').addEventListener('click', () => setSidebar(false));

  /* ---------- Modules ---------- */

  /** Module tiles: live modules open their screen (when the user has the privilege); the rest are on the roadmap. */
  function renderModules() {
    $('modules').replaceChildren(
      ...MODULES.map((m) => {
        const live = Boolean(m.route);
        const allowed = !m.requires || hasPrivilege(m.requires);
        const btn = document.createElement(live && allowed ? 'a' : 'button');
        if (live && allowed) btn.href = m.route;
        else btn.type = 'button';
        btn.className = `module${live ? ' live' : ''}${live && !allowed ? ' locked' : ''}`;
        btn.innerHTML = `<svg viewBox="0 0 24 24">${m.icon}</svg><strong></strong><span></span><em class="module-tag"></em>`;
        btn.querySelector('strong').textContent = m.name;
        btn.querySelector('span').textContent = m.desc;
        btn.querySelector('.module-tag').textContent = live ? (allowed ? 'Open' : 'No access') : 'Coming soon';
        if (!allowed) btn.addEventListener('click', () => toast(`You do not have the privilege to open ${m.name}.`));
        return btn;
      })
    );
  }

  /* ---------- Patients on the dashboard ---------- */

  async function loadPatientDashboard() {
    if (!hasPrivilege('PATIENTS_ACCESS')) return;
    try {
      const res = await api('/api/patients/dashboard');
      if (!res.ok) throw new Error();
      const d = await res.json();
      const fmt = (n) => new Intl.NumberFormat().format(n);
      $('stat-patients-today').textContent = fmt(d.registeredToday);
      $('stat-patients-total').textContent = `${fmt(d.total)} patient${d.total === 1 ? '' : 's'} in total`;
      $('dash-register-patient').hidden = !d.canRegister;

      const stat = (value, label) => {
        const div = document.createElement('div');
        div.className = 'dash-stat';
        const b = document.createElement('strong');
        b.textContent = fmt(value);
        const span = document.createElement('span');
        span.textContent = label;
        div.append(b, span);
        return div;
      };
      $('dash-patient-stats').replaceChildren(stat(d.total, 'Patients'), stat(d.registeredToday, 'Registered today'), stat(d.documents, 'Documents'));

      const list = $('dash-recent');
      if (!d.recent.length) {
        const li = document.createElement('li');
        li.className = 'dash-empty';
        li.textContent = d.canRegister ? 'No patients yet. Use Register patient to add the first one.' : 'No patients at your imaging facilities yet.';
        list.replaceChildren(li);
        return;
      }
      list.replaceChildren(
        ...d.recent.map((p) => {
          const li = document.createElement('li');
          const a = document.createElement('a');
          a.href = '#/patients';
          a.className = 'dash-patient';
          a.addEventListener('click', (e) => {
            e.preventDefault();
            window.DivPACSPatients.openAfterNavigate(p.id);
          });
          const av = document.createElement('span');
          av.className = 'avatar patient-avatar';
          av.textContent = initials(`${p.firstName} ${p.lastName}`);
          const text = document.createElement('span');
          text.className = 'dash-patient-text';
          const name = document.createElement('strong');
          name.textContent = `${p.lastName}, ${p.firstName}`;
          const sub = document.createElement('span');
          sub.textContent = [p.patientId, p.dateOfBirth, p.sex].filter(Boolean).join(' · ');
          text.append(name, sub);
          const when = document.createElement('span');
          when.className = 'dash-when';
          when.textContent = dateTimeFmt.format(new Date(p.updatedAt));
          a.append(av, text, when);
          li.append(a);
          return li;
        })
      );
    } catch (err) {
      if (err.message === 'unauthenticated') return;
      $('stat-patients-today').textContent = '—';
      $('dash-recent').replaceChildren();
    }
  }

  $('dash-patient-search').addEventListener('submit', (e) => {
    e.preventDefault();
    const term = $('dash-patient-q').value.trim();
    $('dash-patient-q').value = '';
    window.DivPACSPatients.searchFor(term);
  });
  $('dash-register-patient').addEventListener('click', () => window.DivPACSPatients.register());

  /* ---------- System status ---------- */

  function badge(ok, text) {
    const el = document.createElement('span');
    el.className = `badge ${ok ? 'ok' : 'bad'}`;
    el.textContent = text;
    return el;
  }

  async function loadStatus() {
    try {
      const res = await api('/api/system/status');
      const s = await res.json();
      $('st-service').replaceChildren(badge(true, `${s.service.name} running`));
      $('st-version').textContent = `v${s.service.version} · Node ${s.service.node}`;
      $('st-ports').textContent = `HTTP ${s.service.httpPort} · HTTPS ${s.service.httpsPort}`;
      $('st-uptime').textContent = formatUptime(s.service.uptimeSeconds);
      if (s.database.connected) {
        $('st-db').replaceChildren(badge(true, `${s.database.database} connected`));
        $('st-sql').textContent = `${s.database.product} (${s.database.edition})`;
      } else {
        $('st-db').replaceChildren(badge(false, 'Unavailable'));
        $('st-sql').textContent = '—';
      }
      $('foot-dot').className = `status-dot ${s.database.connected ? 'ok' : 'bad'}`;
      $('foot-status').textContent = s.database.connected ? 'DivPACSExpress online' : 'Database unavailable';
    } catch (err) {
      if (err.message === 'unauthenticated') return;
      $('st-service').replaceChildren(badge(false, 'Unreachable'));
      $('foot-dot').className = 'status-dot bad';
      $('foot-status').textContent = 'Service unreachable';
    }
    $('st-session').textContent = sessionExpiresAt ? dateTimeFmt.format(sessionExpiresAt) : '—';
  }

  $('refresh-status').addEventListener('click', loadStatus);

  /* ---------- Update popup ---------- */

  // Started at sign-in (the welcome popup); the popup opens when the welcome popup is closed.
  let updateStatusPromise = null;

  function startUpdateCheck() {
    updateStatusPromise = api('/api/system/updates')
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null);
  }

  function continueAfterPopups() {
    if (currentUser?.mustChangePassword) openChangePassword(true);
  }

  async function showUpdatePopupOrContinue() {
    const pending = updateStatusPromise;
    updateStatusPromise = null;
    const status = pending ? await pending : null;
    if (status?.available) openUpdatePopup(status);
    else continueAfterPopups();
  }

  function updateChangeItem(c) {
    const li = document.createElement('li');
    const label = `#${c.number} ${c.title}`;
    if (c.url) {
      const a = document.createElement('a');
      a.href = c.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = label;
      li.append(a);
    } else {
      li.textContent = label;
    }
    return li;
  }

  function openUpdatePopup(status) {
    const admin = status.canUpdate;
    const countText = status.truncated ? `${status.count}+` : String(status.count);
    $('update-title').textContent = admin
      ? `${countText} ${status.count === 1 ? 'update' : 'updates'} available`
      : 'A system update is available';
    $('update-text').textContent = admin
      ? 'New features or fixes were merged on GitHub. Update DivPACS when you are ready.'
      : 'New features or fixes are ready for DivPACS. Please contact your administrator to update.';

    const changes = admin ? status.changes || [] : [];
    const list = $('update-list');
    list.replaceChildren(...changes.map(updateChangeItem));
    if (changes.length && status.count > changes.length) {
      const more = document.createElement('li');
      more.textContent = `and ${status.count - changes.length} more`;
      list.append(more);
    }
    list.hidden = changes.length === 0;

    $('update-now').hidden = !admin;
    $('update-later').textContent = admin ? 'Remind me later' : 'Got it';
    $('update-later').classList.toggle('btn-primary', !admin);
    $('update-later').classList.toggle('btn-ghost', admin);
    $('update-popup').hidden = false;
    (admin ? $('update-now') : $('update-later')).focus();
  }

  function closeUpdatePopup() {
    $('update-popup').hidden = true;
    continueAfterPopups();
  }

  $('update-later').addEventListener('click', closeUpdatePopup);
  /* The update itself runs in a Windows task. This page starts it, then watches until the service is back. */
  let updateWatch = null;

  function showUpdateRun(text, { done = false, title } = {}) {
    $('update-popup').hidden = true;
    $('update-run').hidden = false;
    if (title) $('update-run-title').textContent = title;
    $('update-run-text').textContent = text;
    $('update-run-close').hidden = !done;
    if (done) $('update-run-close').focus();
  }

  function stopUpdateWatch() {
    clearInterval(updateWatch);
    updateWatch = null;
  }

  function watchUpdate() {
    const startedAt = Date.now();
    let wentDown = false;
    let busy = false;
    updateWatch = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        let status = null;
        try {
          const res = await fetch('/api/system/update-status', { credentials: 'same-origin', cache: 'no-store' });
          if (res.status === 401) { window.location.replace('/'); return; }
          if (res.ok) status = await res.json();
        } catch { /* the service is restarting */ }

        if (!status) {
          wentDown = true;
          showUpdateRun('DivPACS is restarting. This page reloads when it is ready.');
        } else if (status.phase === 'failed') {
          stopUpdateWatch();
          showUpdateRun(status.message || 'The update did not finish.', { done: true, title: 'Update did not finish' });
        } else if (status.phase === 'done') {
          stopUpdateWatch();
          window.location.replace('/');
        } else if (status.phase === 'queued' && Date.now() - startedAt > 3 * 60 * 1000) {
          stopUpdateWatch();
          showUpdateRun('The update did not start. Check that the DivPACSUpdate task exists and that its account is signed in to Windows.', { done: true, title: 'Update did not start' });
        } else if (!wentDown) {
          showUpdateRun(status.message || 'Working on it.');
        }
      } finally {
        busy = false;
      }
    }, 3000);
  }

  $('update-run-close').addEventListener('click', () => {
    $('update-run').hidden = true;
    continueAfterPopups();
  });

  $('update-now').addEventListener('click', async () => {
    $('update-now').disabled = true;
    try {
      const res = await api('/api/system/update', { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        toast(body.error?.message || 'The update could not be started.');
        return;
      }
      showUpdateRun('Starting the update. Please keep this page open; DivPACS will be unavailable for a minute or two.');
      watchUpdate();
    } catch {
      toast('The update could not be started.');
    } finally {
      $('update-now').disabled = false;
    }
  });
  $('update-popup').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeUpdatePopup();
  });
  $('update-popup').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeUpdatePopup();
    if (e.key === 'Tab') {
      const buttons = [$('update-now'), $('update-later')].filter((b) => !b.hidden);
      const i = buttons.indexOf(document.activeElement);
      e.preventDefault();
      buttons[(i + (e.shiftKey ? buttons.length - 1 : 1)) % buttons.length].focus();
    }
  });

  /* ---------- Boot ---------- */

  async function boot() {
    tickClock();
    setInterval(tickClock, 15000);

    const res = await api('/api/auth/me');
    if (!res.ok) {
      toast('Could not load your profile. Please refresh the page.');
      return;
    }
    const body = await res.json();
    currentUser = body.user;
    T.setZone(body.server?.timeZone);
    sessionExpiresAt = new Date(body.session.expiresAt);
    renderUser(currentUser);
    loadStatus();
    setInterval(loadStatus, 60000);

    applyPrivileges();
    renderModules();
    const shared = {
      api,
      initials,
      toast,
      setTitle,
      refreshRoute: route,
      currentUserId: () => currentUser.id,
      hasPrivilege,
      hasPrivilegeAt,
      isSystemAdmin,
      formatDateTime: (v) => dateTimeFmt.format(new Date(v)),
    };
    window.DivPACSForms.init(shared);
    window.DivPACSDirectory.init(shared);
    window.DivPACSCatalogs.init(shared);
    window.DivPACSPatients.init(shared);
    window.DivPACSOrders.init(shared);
    window.DivPACSSettings.init(shared);
    window.DivPACSCommLogs.init(shared);
    window.DivPACSImages.init(shared);
    window.addEventListener('hashchange', route);
    route();

    const params = new URLSearchParams(window.location.search);
    if (params.has('welcome')) {
      history.replaceState(null, '', `/app${window.location.hash}`);
      startUpdateCheck();
      openWelcome();
    } else if (currentUser.mustChangePassword) {
      openChangePassword(true);
    }
  }

  /* ---------- Privileges ---------- */

  const isSystemAdmin = () => Boolean(currentUser?.isSystemAdmin);
  /** Held at some imaging facility (or SYSTEM_ADMIN): decides which screens and menus to show. */
  const hasPrivilege = (code) => (code === 'SYSTEM_ADMIN' ? isSystemAdmin() : isSystemAdmin() || Boolean(currentUser?.privileges?.includes(code)));
  /** Held at one specific imaging facility: decides which buttons work for that imaging facility. */
  const hasPrivilegeAt = (code, imagingFacilityId) =>
    isSystemAdmin() || Boolean(currentUser?.privilegesByImagingFacility?.[imagingFacilityId]?.includes(code));
  const hasAny = (codes) => codes.some(hasPrivilege);

  /** Shows or hides every element marked data-requires="CODE [CODE…]" (at least one must be held). */
  function applyPrivileges(root = document) {
    root.querySelectorAll('[data-requires]').forEach((node) => {
      node.hidden = !hasAny(node.dataset.requires.split(/\s+/));
    });
    const group = $('nav-admin');
    group.hidden = ![...group.querySelectorAll('[data-requires]')].some((n) => !n.hidden);
    if ($('nav-users-roles').hidden) $('nav-users-roles-sub').hidden = true;
    if ($('nav-logs').hidden) $('nav-logs-sub').hidden = true;
  }

  /* ---------- Views (hash routing) ----------
     #/  #/users[?role=CODE]  #/roles  #/imaging-facilities  #/imaging-facility/<id>?tab=users|roles|imaging|procedures|diagnoses|insurance[&role=CODE] */

  // Any of these at some imaging facility opens Imaging Facilities: to see its users, edit it, or manage its locations or lists.
  const IMAGING_FACILITY_OPENERS = ['USERS_ACCESS', 'IMAGING_FACILITIES_ADD', 'LOCATIONS_ADD', 'PROCEDURE_CODES_VIEW', 'PROCEDURE_CODES_EDIT', 'DIAGNOSIS_CODES_VIEW', 'DIAGNOSIS_CODES_EDIT', 'INSURANCE_VIEW', 'INSURANCE_EDIT', 'ORDER_LISTS_EDIT'];
  const VIEWS = {
    dashboard: { el: 'view-dashboard', title: 'Dashboard', crumb: 'DivPACS' },
    users: { el: 'view-users', title: 'Users', crumb: 'Users & Roles', requires: ['USERS_ACCESS'], group: 'users-roles' },
    roles: { el: 'view-roles', title: 'Roles', crumb: 'Users & Roles', requires: ['USERS_ACCESS'], group: 'users-roles' },
    imagingFacilities: { el: 'view-imaging-facilities', title: 'Imaging Facilities', crumb: 'Administration', requires: IMAGING_FACILITY_OPENERS, nav: 'imagingFacilities' },
    imagingFacility: { el: 'view-imaging-facility', title: 'Imaging Facility', crumb: 'Imaging Facilities', requires: IMAGING_FACILITY_OPENERS, nav: 'imagingFacilities' },
    patients: { el: 'view-patients', title: 'Patients', crumb: 'Clinical', requires: ['PATIENTS_ACCESS'] },
    orders: { el: 'view-orders', title: 'Orders', crumb: 'Clinical', requires: ['ORDERS_ACCESS'] },
    settings: { el: 'view-settings', title: 'Settings', crumb: 'Administration', requires: ['SETTINGS_ACCESS'] },
  };

  function parseHash() {
    const raw = window.location.hash.replace(/^#\/?/, '');
    const [path, query] = raw.split('?');
    const params = new URLSearchParams(query || '');
    const imagingFacilityMatch = /^imaging-facility\/(\d{1,10})$/.exec(path);
    if (imagingFacilityMatch) return { name: 'imagingFacility', id: Number(imagingFacilityMatch[1]), params };
    // Old bookmark: locations now live inside each imaging facility.
    if (path === 'imaging-centers') return { name: 'imagingFacilities', params };
    if (path === 'imaging-facilities') return { name: 'imagingFacilities', params };
    return { name: VIEWS[path] ? path : 'dashboard', params };
  }

  function setUsersRolesOpen(open) {
    $('nav-users-roles-sub').hidden = !open;
    $('nav-users-roles').setAttribute('aria-expanded', String(open));
    $('nav-users-roles').classList.toggle('open', open);
  }

  function setTitle(title, crumb) {
    $('page-title').textContent = title;
    $('page-crumb').textContent = crumb;
    document.title = `DivPACS | ${title}`;
  }

  function route() {
    try {
      showRoute();
    } catch (err) {
      console.error('DivPACS navigation failed', err);
      toast(`This screen could not be opened (${err.message}). Press Ctrl + F5 to reload DivPACS.`);
    }
  }

  function showRoute() {
    let { name, id, params } = parseHash();
    if (VIEWS[name].requires && !hasAny(VIEWS[name].requires)) {
      toast('You do not have the privilege to open this section.');
      history.replaceState(null, '', '/app#/');
      name = 'dashboard';
    }
    const view = VIEWS[name];

    for (const v of Object.values(VIEWS)) $(v.el).hidden = v !== view;
    setTitle(view.title, view.crumb);

    const navKey = view.nav || name;
    document.querySelectorAll('.nav-item[data-route]').forEach((a) => {
      const active = a.dataset.route === navKey;
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    $('nav-users-roles').classList.toggle('has-active', view.group === 'users-roles');
    if (view.group === 'users-roles') setUsersRolesOpen(true);

    window.DivPACSForms.close();
    setSidebar(false);
    $('content').scrollTop = 0;
    window.scrollTo(0, 0);

    const dir = window.DivPACSDirectory;
    if (name === 'dashboard') loadPatientDashboard();
    if (name === 'users') dir.showUsers(params.get('role'));
    else if (name === 'roles') dir.showRoles();
    else if (name === 'imagingFacilities') dir.showImagingFacilities();
    else if (name === 'imagingFacility') dir.showImagingFacility(id, params.get('tab'), params.get('role'));
    else if (name === 'patients') window.DivPACSPatients.show();
    else if (name === 'orders') window.DivPACSOrders.show();
    else if (name === 'settings') window.DivPACSSettings.show();
  }

  $('nav-logs').addEventListener('click', () => {
    const open = $('nav-logs-sub').hidden;
    $('nav-logs-sub').hidden = !open;
    $('nav-logs').setAttribute('aria-expanded', String(open));
    $('nav-logs').classList.toggle('open', open);
  });
  $('nav-communication-logs').addEventListener('click', (e) => window.DivPACSCommLogs.open(e.currentTarget));

  $('nav-users-roles').addEventListener('click', () => {
    const open = $('nav-users-roles-sub').hidden;
    setUsersRolesOpen(open);
    if (open && !parseHash().name.match(/^(users|roles)$/)) window.location.hash = '#/users';
  });

  boot().catch((err) => {
    if (err.message === 'unauthenticated') return;
    console.error('DivPACS failed to start', err);
    // fetch() rejects with a TypeError only when the request never reached the server.
    const offline = err instanceof TypeError && /fetch|network/i.test(err.message);
    toast(
      offline
        ? 'Could not reach the DivPACSExpress service.'
        : `The page did not load correctly (${err.message}). Press Ctrl + F5 to reload it.`
    );
  });
})();
