(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  // Fixed markup only; user data is never passed to icon().
  const ICONS = {
    ADMIN: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6l8-3z"/><path d="M9 12l2 2 4-4"/>',
    RADIOLOGIST: '<path d="M5 3v6a5 5 0 0 0 10 0V3"/><path d="M10 14v2a5 5 0 0 0 10 0v-3"/><circle cx="20" cy="11" r="2"/>',
    TECHNOLOGIST: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8z"/><path d="M12 9v6M9 12h6"/>',
    RECEPTION: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
    REFERRING: '<rect x="3" y="8" width="18" height="8" rx="4" transform="rotate(-45 12 12)"/><path d="M8.5 8.5l7 7"/>',
    PACS_ADMIN: '<path d="M9 3h6M10 3v6L4 19a2 2 0 0 0 2 3h12a2 2 0 0 0 2-3l-6-10V3"/>',
    MANAGER: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
    USERS: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6"/><path d="M16 4a4 4 0 0 1 0 8M22 21c0-3-2-5-5-6"/>',
    IMAGING_FACILITY: '<path d="M4 21V7l8-4 8 4v14"/><path d="M2 21h20M12 8v6M9 11h6M9 21v-3h6v3"/>',
    IMAGING: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2"/>',
    SEARCH_EMPTY: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    ALERT: '<circle cx="12" cy="12" r="10"/><path d="M12 8v5M12 16.5v.01"/>',
    CLOSE: '<path d="M6 6l12 12M18 6L6 18"/>',
    ARROW: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  };
  const TONES = { ADMIN: 'slate', RADIOLOGIST: 'teal', TECHNOLOGIST: 'blue', RECEPTION: 'amber', REFERRING: 'violet', PACS_ADMIN: 'rose', MANAGER: 'green' };
  const FALLBACK_TONES = ['teal', 'blue', 'violet', 'amber', 'rose', 'green', 'slate'];

  const $ = (id) => document.getElementById(id);
  let helpers = null;
  let requestSeq = 0;

  /**
   * The Users and Roles screens exist twice: system-wide (#/users, #/roles) and inside an imaging facility
   * (#/imaging-facility/<id>?tab=users|roles). A scope holds the element ids and URLs for one of them; with a
   * imaging facility, lists are filtered to its members and users are grouped by the role they hold there.
   */
  const SCOPES = {
    global: {
      imagingFacility: null,
      ids: { tabs: 'role-tabs', body: 'users-body', search: 'user-search', rolesGrid: 'roles-grid' },
      usersHref: (role) => `#/users${role ? `?role=${encodeURIComponent(role)}` : ''}`,
      query: () => '',
      state: { roles: [], users: [], roleCode: null, sort: { key: 'name', dir: 1 } },
    },
    imagingFacility: {
      imagingFacility: null,
      ids: { tabs: 'imaging-facility-role-tabs', body: 'imaging-facility-users-body', search: 'imaging-facility-user-search', rolesGrid: 'imaging-facility-roles-grid' },
      usersHref(role) {
        return `#/imaging-facility/${this.imagingFacility.id}?tab=users${role ? `&role=${encodeURIComponent(role)}` : ''}`;
      },
      query() {
        return `imagingFacility=${this.imagingFacility.id}`;
      },
      state: { roles: [], users: [], roleCode: null, sort: { key: 'name', dir: 1 } },
    },
  };
  let current = SCOPES.global;

  /* ---------- DOM helpers ---------- */

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : String(child));
    }
    return node;
  }

  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = ICONS[name] || ICONS.USERS;
    return svg;
  }

  const toneOf = (code, index) => TONES[code] || FALLBACK_TONES[index % FALLBACK_TONES.length];
  const toneIcon = (role, index) => el('span', { class: `tone-icon tone-${toneOf(role.code, index)}` }, icon(role.code));
  const loading = (text) => el('div', { class: 'empty', role: 'status' }, el('span', { class: 'spinner dark' }), el('span', { text }));
  const emptyState = (title, text, iconName = 'USERS', extraClass = '') =>
    el('div', { class: `empty ${extraClass}` }, icon(iconName), el('strong', { text: title }), el('span', { text }));

  async function fetchJson(path) {
    const res = await helpers.api(path);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error?.message || 'The request failed. Please try again.');
    return body;
  }

  const withQuery = (path, ...parts) => {
    const q = parts.filter(Boolean).join('&');
    return q ? `${path}?${q}` : path;
  };

  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const fullName = (u) => [u.prefix, u.firstName, u.lastName].filter(Boolean).join(' ') || u.displayName;
  const phoneWithExt = (phone, ext) => (phone ? (ext ? `${phone} ext. ${ext}` : phone) : null);
  const place = (x) => [x.city, x.stateProvince].filter(Boolean).join(', ');

  function statusBadge(u) {
    if (u.isLockedOut) return el('span', { class: 'badge warn', text: 'Locked' });
    if (!u.isActive) return el('span', { class: 'badge muted', text: 'Inactive' });
    return el('span', { class: 'badge ok', text: 'Active' });
  }

  /* ---------- Users list (system-wide or one imaging facility) ---------- */

  function renderRoleTabs(scope) {
    const s = scope.state;
    const total = s.totalUsers ?? s.roles.reduce((sum, r) => sum + r.userCount, 0);
    const tab = (href, selected, iconNode, name, count, tone) =>
      el(
        'a',
        { class: `role-tab tone-${tone}`, href, 'aria-current': selected ? 'true' : null },
        iconNode,
        el('span', null, el('span', { class: 'role-tab-name', text: name }), el('span', { class: 'role-tab-count', text: plural(count, 'user') }))
      );

    const tabs = [
      tab(scope.usersHref(null), !s.roleCode, el('span', { class: 'tone-icon tone-brand' }, icon('USERS')), 'All users', total, 'brand'),
      ...s.roles.map((r, i) => tab(scope.usersHref(r.code), s.roleCode === r.code, toneIcon(r, i), r.name, r.userCount, toneOf(r.code, i))),
    ];
    const strip = $(scope.ids.tabs);
    strip.replaceChildren(...tabs);
    strip.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  const SORT_COLUMNS = { Name: 'name', Role: 'role' };

  function sortHeader(scope, label) {
    const key = SORT_COLUMNS[label];
    if (!key) return el('th', { scope: 'col', text: label });
    const { sort } = scope.state;
    const active = sort.key === key;
    return el(
      'th',
      { scope: 'col', 'aria-sort': active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none' },
      el(
        'button',
        {
          type: 'button',
          class: 'sort-btn',
          onclick: () => {
            scope.state.sort = { key, dir: active ? -sort.dir : 1 };
            renderUserList(scope);
          },
        },
        label,
        el('span', { class: 'sort-arrow', 'aria-hidden': 'true', text: active ? (sort.dir === 1 ? '▲' : '▼') : '↕' })
      )
    );
  }

  /** Rows are { user, roleNames } where roleNames are the roles the user holds at the section's imaging facility. */
  function userTable(scope, rows) {
    const { key, dir } = scope.state.sort;
    const sortValue = (r) => (key === 'role' ? r.roleNames.join(', ') : fullName(r.user));
    const sorted = [...rows].sort(
      (a, b) =>
        dir * sortValue(a).localeCompare(sortValue(b), undefined, { sensitivity: 'base' }) ||
        fullName(a.user).localeCompare(fullName(b.user), undefined, { sensitivity: 'base' })
    );
    const trs = sorted.map(({ user: u, roleNames }) =>
      el(
        'tr',
        { onclick: () => openUser(u.id), 'data-user-id': String(u.id) },
        el(
          'td',
          { class: 'cell-name', 'data-label': 'Name' },
          el(
            'button',
            { type: 'button', class: 'user-link', 'aria-label': `Edit ${fullName(u)}` },
            el('span', { class: 'avatar', text: helpers.initials(fullName(u)) }),
            el(
              'span',
              null,
              el('span', { class: 'cell-main' }, fullName(u), u.isSystemAdmin ? el('span', { class: 'badge sysadmin', text: 'System admin' }) : null),
              el('span', { class: 'cell-sub', text: u.username })
            )
          )
        ),
        el('td', { 'data-label': 'Role', class: roleNames.length ? '' : 'muted', text: roleNames.join(', ') || '—' }),
        el(
          'td',
          { 'data-label': 'Contact' },
          el('span', null, el('span', { class: u.email ? '' : 'muted', text: u.email || 'No email' }), u.mobilePhone ? el('span', { class: 'cell-sub', text: u.mobilePhone }) : null)
        ),
        el('td', { 'data-label': 'Work phone', class: u.workPhone ? '' : 'muted', text: phoneWithExt(u.workPhone, u.workPhoneExt) || '—' }),
        el('td', { 'data-label': 'Location', class: u.city ? '' : 'muted', text: place(u) || '—' }),
        el('td', { 'data-label': 'Status' }, statusBadge(u)),
        el('td', { 'data-label': 'Last sign-in', class: u.lastLoginAt ? '' : 'muted', text: u.lastLoginAt ? helpers.formatDateTime(u.lastLoginAt) : 'Never' })
      )
    );
    return el(
      'div',
      { class: 'table-wrap' },
      el(
        'table',
        { class: 'user-table' },
        el('thead', null, el('tr', null, ['Name', 'Role', 'Contact', 'Work phone', 'Location', 'Status', 'Last sign-in'].map((h) => sortHeader(scope, h)))),
        el('tbody', null, trs)
      )
    );
  }

  const matchesSearch = (u, term) =>
    !term || [u.displayName, u.firstName, u.lastName, u.username, u.email, u.mobilePhone, u.city].filter(Boolean).some((v) => v.toLowerCase().includes(term));

  /** Members of one imaging facility (limited to the selected role tab), each with the roles they hold there. */
  function imagingFacilityRows(scope, imagingFacilityId, users) {
    const { roleCode } = scope.state;
    return users
      .map((user) => {
        const here = user.memberships.filter((m) => m.imagingFacilityId === imagingFacilityId);
        return { user, here };
      })
      .filter(({ here }) => here.length && (!roleCode || here.some((m) => m.roleCode === roleCode)))
      .map(({ user, here }) => ({ user, roleNames: [...new Set(here.map((m) => m.roleName).filter(Boolean))].sort() }));
  }

  // Imaging Facility ids whose section the user has collapsed; kept across re-renders (search, sort, role tab).
  const collapsedImagingFacilities = new Set();

  function imagingFacilitySection(scope, h, rows) {
    const details = el(
      'details',
      { class: 'imaging-facility-group', open: !collapsedImagingFacilities.has(h.id) },
      el(
        'summary',
        { class: 'imaging-facility-group-head' },
        el('span', { class: 'imaging-facility-chevron', 'aria-hidden': 'true' }),
        el('span', { class: 'tone-icon tone-teal' }, icon('IMAGING_FACILITY')),
        el('h3', { text: h.name }),
        el('span', { class: 'pill', text: plural(rows.length, 'user') })
      ),
      el('div', { class: 'user-group' }, userTable(scope, rows))
    );
    details.addEventListener('toggle', () => (details.open ? collapsedImagingFacilities.delete(h.id) : collapsedImagingFacilities.add(h.id)));
    return details;
  }

  /** The imaging facilities present in the loaded users, in name order. */
  function imagingFacilitiesIn(users) {
    const map = new Map();
    for (const u of users) for (const m of u.memberships) map.set(m.imagingFacilityId, m.imagingFacilityName);
    return [...map.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }

  function renderUserList(scope) {
    const s = scope.state;
    const term = $(scope.ids.search).value.trim().toLowerCase();
    const users = s.users.filter((u) => matchesSearch(u, term));
    const body = $(scope.ids.body);
    const roleName = s.roleCode ? s.roles.find((r) => r.code === s.roleCode)?.name : null;
    const where = scope.imagingFacility ? ` at ${scope.imagingFacility.name}` : '';

    const imagingFacilities = scope.imagingFacility ? [{ id: scope.imagingFacility.id, name: scope.imagingFacility.name }] : imagingFacilitiesIn(users);
    // Several imaging facilities: a collapsible section per imaging facility, each one table. One imaging facility: the table only.
    const sections = imagingFacilities
      .map((h) => ({ h, rows: imagingFacilityRows(scope, h.id, users) }))
      .filter((x) => x.rows.length)
      .map(({ h, rows }) => (imagingFacilities.length > 1 ? imagingFacilitySection(scope, h, rows) : el('div', { class: 'user-group' }, userTable(scope, rows))));

    if (!sections.length) {
      const what = roleName ? `No ${roleName}${where}` : `No user${where}`;
      body.replaceChildren(
        term
          ? emptyState('No matching users', `${what} matches "${term}".`, 'SEARCH_EMPTY')
          : emptyState(
              'No users yet',
              roleName
                ? `No one has the ${roleName} role${where} yet.`
                : scope.imagingFacility
                  ? `No one belongs to ${scope.imagingFacility.name} yet. Use Add user, or add the imaging facility to an existing user.`
                  : 'There are no users you have access to.'
            )
      );
      return;
    }
    body.replaceChildren(...sections);
  }

  async function loadUsers(scope, roleCode) {
    const seq = ++requestSeq;
    current = scope;
    $(scope.ids.body).replaceChildren(loading('Loading users…'));

    const [rolesResult, usersResult] = await Promise.allSettled([
      fetchJson(withQuery('/api/admin/roles', scope.query())),
      fetchJson(withQuery('/api/admin/users', scope.query(), roleCode && `role=${encodeURIComponent(roleCode)}`)),
    ]);
    if (seq !== requestSeq) return;

    if (rolesResult.status === 'rejected') {
      $(scope.ids.tabs).replaceChildren();
      $(scope.ids.body).replaceChildren(emptyState('Could not load roles', rolesResult.reason.message, 'ALERT', 'error'));
      return;
    }
    scope.state.roles = rolesResult.value.roles;
    scope.state.roleCode = roleCode && scope.state.roles.some((r) => r.code === roleCode) ? roleCode : null;
    renderRoleTabs(scope);

    if (usersResult.status === 'rejected') {
      $(scope.ids.body).replaceChildren(emptyState('Could not load users', usersResult.reason.message, 'ALERT', 'error'));
      return;
    }
    scope.state.users = usersResult.value.users;
    if (!roleCode) {
      scope.state.totalUsers = scope.state.users.length;
      renderRoleTabs(scope);
    }
    renderUserList(scope);
  }

  /* ---------- Roles grid (system-wide or one imaging facility) ---------- */

  async function loadRoles(scope) {
    const seq = ++requestSeq;
    current = scope;
    const grid = $(scope.ids.rolesGrid);
    grid.replaceChildren(loading('Loading roles…'));

    let roles;
    try {
      roles = (await fetchJson(withQuery('/api/admin/roles', scope.query()))).roles;
    } catch (err) {
      if (seq === requestSeq) grid.replaceChildren(emptyState('Could not load roles', err.message, 'ALERT', 'error'));
      return;
    }
    if (seq !== requestSeq) return;

    if (!scope.imagingFacility) $('roles-summary').textContent = `${plural(roles.length, 'default role')}. Every new imaging facility starts with a copy of these; each imaging facility then changes its own on its Roles tab. User counts are across all your imaging facilities.`;
    if (!roles.length) {
      grid.replaceChildren(emptyState('No roles yet', 'Run "npm run setup" to create the standard roles.'));
      return;
    }

    grid.replaceChildren(
      ...roles.map((r, i) =>
        el(
          'article',
          { class: `role-card tone-${toneOf(r.code, i)}` },
          el('div', { class: 'role-card-head' }, toneIcon(r, i), el('div', null, el('h3', { text: r.name }), el('span', { class: 'code-chip', text: r.code }))),
          el('p', { text: r.description || 'No description.' }),
          el('div', { class: 'priv-count' }, `${plural(r.privilegeCount ?? 0, 'privilege')}`),
          el(
            'div',
            { class: 'role-stats' },
            el('div', null, el('strong', { text: String(r.userCount) }), el('span', { text: r.userCount === 1 ? 'User' : 'Users' })),
            el('div', null, el('strong', { text: String(r.activeCount) }), el('span', { text: 'Active' })),
            el('div', null, el('strong', { text: String(r.userCount - r.activeCount) }), el('span', { text: 'Inactive' }))
          ),
          el(
            'div',
            { class: 'role-card-actions' },
            el('button', {
              type: 'button',
              class: 'btn btn-ghost role-card-link',
              text: (scope.imagingFacility ? helpers.hasPrivilegeAt('USERS_EDIT', scope.imagingFacility.id) : helpers.isSystemAdmin()) ? 'Edit role' : 'View role',
              onclick: () => openRole(r.id),
            }),
            el('a', { class: 'btn btn-ghost role-card-link', href: scope.usersHref(r.code) }, el('span', { text: 'View users' }), icon('ARROW'))
          )
        )
      )
    );
  }

  /* ---------- Imaging Facilities ---------- */

  function entityCard({ tone, iconName, title, chip, inactive, lines, stats, actions }) {
    return el(
      'article',
      { class: `entity-card tone-${tone}` },
      el(
        'div',
        { class: 'role-card-head' },
        el('span', { class: `tone-icon tone-${tone}` }, icon(iconName)),
        el('div', null, el('h3', { text: title }), chip ? el('span', { class: 'code-chip', text: chip }) : null, inactive ? el('span', { class: 'badge muted', text: 'Inactive' }) : null)
      ),
      el('div', { class: 'entity-lines' }, lines.filter(Boolean).map((l) => el('div', null, l))),
      stats,
      el('div', { class: 'role-card-actions' }, actions)
    );
  }

  async function showImagingFacilities() {
    const seq = ++requestSeq;
    const grid = $('imaging-facilities-grid');
    grid.replaceChildren(loading('Loading imaging facilities…'));
    let imagingFacilities;
    try {
      imagingFacilities = (await fetchJson('/api/admin/imaging-facilities')).imagingFacilities;
    } catch (err) {
      if (seq === requestSeq) grid.replaceChildren(emptyState('Could not load imaging facilities', err.message, 'ALERT', 'error'));
      return;
    }
    if (seq !== requestSeq) return;

    $('imaging-facilities-summary').textContent = `${imagingFacilities.length} imaging facilit${imagingFacilities.length === 1 ? 'y' : 'ies'} in DivPACS. Open one to manage its users, roles, locations, codes and insurance companies.`;
    if (!imagingFacilities.length) {
      grid.replaceChildren(emptyState('No imaging facilities yet', 'Use Add imaging facility to create the first one.', 'IMAGING_FACILITY'));
      return;
    }
    grid.replaceChildren(
      ...imagingFacilities.map((h) =>
        entityCard({
          tone: h.isActive ? 'teal' : 'slate',
          iconName: 'IMAGING_FACILITY',
          title: h.name,
          chip: `Issuer ${h.issuerOfPatientId}`,
          inactive: !h.isActive,
          lines: [place(h) || el('span', { class: 'muted', text: 'No address yet' }), h.contactName ? `Contact: ${[h.contactName, h.contactPhone].filter(Boolean).join(' · ')}` : null],
          stats: el('div', { class: 'role-stats single' }, el('div', null, el('strong', { text: String(h.userCount) }), el('span', { text: h.userCount === 1 ? 'User' : 'Users' }))),
          actions: [
            h.permissions.editImagingFacility
              ? el('button', { type: 'button', class: 'btn btn-ghost role-card-link', text: 'Edit', onclick: () => openImagingFacility(h.id) })
              : null,
            el(
              'a',
              { class: `btn btn-ghost role-card-link${h.permissions.editImagingFacility ? '' : ' wide'}`, href: `#/imaging-facility/${h.id}` },
              el('span', { text: 'Open' }),
              icon('ARROW')
            ),
          ],
        })
      )
    );
  }

  const IMAGING_FACILITY_TABS = [
    { key: 'users', link: 'imaging-facility-tab-users', pane: 'imaging-facility-users-pane', allowed: (perms) => perms.viewUsers },
    { key: 'roles', link: 'imaging-facility-tab-roles', pane: 'imaging-facility-roles-pane', allowed: (perms) => perms.viewUsers },
    { key: 'imaging', link: 'imaging-facility-tab-imaging', pane: 'imaging-facility-imaging-pane', allowed: (perms) => perms.manageLocations },
    // Each list has its own view and edit privilege at this imaging facility (perms.lists).
    ...['procedures', 'diagnoses', 'insurance', 'statuses', 'priorities'].map((key) => ({
      key,
      link: `imaging-facility-tab-${key}`,
      pane: 'imaging-facility-catalog-pane',
      allowed: (perms) => Boolean(perms.lists?.[key]?.view),
      catalog: true,
    })),
  ];

  /** #/imaging-facility/<id>[?tab=users|roles|imaging|procedures|diagnoses|insurance][&role=CODE]. Without a tab (or one not allowed), the first allowed tab. */
  async function showImagingFacility(id, requestedTab, roleCode) {
    const seq = ++requestSeq;
    let imagingFacility;
    try {
      imagingFacility = (await fetchJson(`/api/admin/imaging-facilities/${encodeURIComponent(id)}`)).imagingFacility;
    } catch (err) {
      if (seq !== requestSeq) return;
      $('imaging-facility-heading').textContent = 'Imaging Facility';
      $('imaging-facility-meta').textContent = '';
      for (const t of IMAGING_FACILITY_TABS) $(t.pane).hidden = t.key !== 'users';
      $('imaging-facility-role-tabs').replaceChildren();
      $('imaging-facility-users-body').replaceChildren(emptyState('Could not open this imaging facility', err.message, 'ALERT', 'error'));
      return;
    }
    if (seq !== requestSeq) return;

    const f = imagingFacility.fields;
    const scope = SCOPES.imagingFacility;
    if (scope.imagingFacility?.id !== imagingFacility.id) $('imaging-facility-user-search').value = '';
    scope.imagingFacility = { id: imagingFacility.id, name: f.name };

    $('imaging-facility-heading').textContent = f.name;
    $('imaging-facility-meta').textContent = [`Issuer of Patient ID ${f.issuerOfPatientId}`, place(f), f.isActive ? null : 'Inactive'].filter(Boolean).join(' · ');
    helpers.setTitle(f.name, 'Imaging Facilities');

    const perms = imagingFacility.permissions;
    const allowedTabs = IMAGING_FACILITY_TABS.filter((t) => t.allowed(perms));
    const tab = allowedTabs.find((t) => t.key === requestedTab) || allowedTabs[0];
    for (const t of IMAGING_FACILITY_TABS) {
      const link = $(t.link);
      link.hidden = !allowedTabs.includes(t);
      link.href = `#/imaging-facility/${imagingFacility.id}?tab=${t.key}`;
      if (t === tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    for (const pane of new Set(IMAGING_FACILITY_TABS.map((t) => t.pane))) $(pane).hidden = !tab || tab.pane !== pane;
    $('edit-imaging-facility').hidden = !perms.editImagingFacility;
    $('imaging-facility-add-user').hidden = !perms.editUsers;
    $('imaging-facility-add-role').hidden = !(helpers.isSystemAdmin() || perms.editUsers);
    document.querySelector('#view-imaging-facility .segmented').hidden = !allowedTabs.length;
    if (!tab) return;

    if (tab.catalog) await window.DivPACSCatalogs.show(tab.key, scope.imagingFacility, perms.lists[tab.key].edit);
    else if (tab.key === 'roles') await loadRoles(scope);
    else if (tab.key === 'imaging') await loadLocations(imagingFacility.id, seq);
    else await loadUsers(scope, roleCode);
  }

  /* ---------- Locations ---------- */

  /** The locations of the imaging facility that is open; `seq` is that page load's request number. */
  async function loadLocations(imagingFacilityId, seq) {
    const grid = $('imaging-grid');
    grid.replaceChildren(loading('Loading locations…'));
    let facilities;
    let modalities;
    try {
      [{ facilities }, { modalities }] = await Promise.all([
        fetchJson(`/api/admin/imaging-facilities/${encodeURIComponent(imagingFacilityId)}/locations`),
        fetchJson('/api/admin/modalities'),
      ]);
    } catch (err) {
      if (seq === requestSeq) grid.replaceChildren(emptyState('Could not load locations', err.message, 'ALERT', 'error'));
      return;
    }
    if (seq !== requestSeq) return;

    const names = new Map(modalities.map((m) => [m.code, m.name]));
    const imagingFacilityName = SCOPES.imagingFacility.imagingFacility?.name || 'this imaging facility';
    $('imaging-summary').textContent = `${plural(facilities.length, 'location')} at ${imagingFacilityName} and the modalities each one offers.`;
    if (!facilities.length) {
      grid.replaceChildren(emptyState('No locations yet', `Use Add location to add the first one to ${imagingFacilityName}.`, 'IMAGING'));
      return;
    }
    grid.replaceChildren(
      ...facilities.map((f) =>
        entityCard({
          tone: f.isActive ? 'violet' : 'slate',
          iconName: 'IMAGING',
          title: f.name,
          inactive: !f.isActive,
          lines: [
            [place(f), f.country].filter(Boolean).join(', ') || el('span', { class: 'muted', text: 'No address yet' }),
            f.contactName ? `Contact: ${[f.contactName, f.contactPhone].filter(Boolean).join(' · ')}` : null,
          ],
          stats: el(
            'div',
            { class: 'modality-chips', 'aria-label': 'Modalities' },
            f.modalities.length
              ? f.modalities.map((c) => el('span', { class: 'modality-chip', title: names.get(c) || c, text: c }))
              : el('span', { class: 'muted', text: 'No modalities listed' })
          ),
          actions: [
            el('button', { type: 'button', class: 'btn btn-ghost role-card-link wide', text: 'Edit location', onclick: () => openFacility(f.id) }),
            el('button', { type: 'button', class: 'btn btn-ghost role-card-link wide', text: 'DICOM stations', onclick: (e) => window.DivPACSDicomNodes.open(f, e.currentTarget) }),
          ],
        })
      )
    );
  }

  /* ---------- Opening records ---------- */

  const refreshCurrent = () => helpers.refreshRoute();

  function openUser(id) {
    window.DivPACSForms.openEditUser(id, {
      onSaved: (result) => {
        if (result.unchanged) return;
        helpers.toast(`${result.user.displayName} was updated.`);
        refreshCurrent();
      },
      onDeleted: (deleted) => {
        helpers.toast(`${deleted.displayName} (${deleted.username}) was deleted.`);
        refreshCurrent();
      },
    });
  }

  function openRole(id) {
    window.DivPACSForms.openEditRole(id, {
      onSaved: (result) => {
        if (result.unchanged) return;
        helpers.toast(`Role ${result.role.name} was updated.`);
        refreshCurrent();
      },
      onDeleted: (deleted) => {
        helpers.toast(`Role ${deleted.name} (${deleted.code}) was deleted.`);
        refreshCurrent();
      },
    });
  }

  function openImagingFacility(id) {
    window.DivPACSForms.openEditImagingFacility(id, {
      onSaved: (result) => {
        if (result.unchanged) return;
        helpers.toast(`${result.imagingFacility.name} was updated.`);
        refreshCurrent();
      },
    });
  }

  function openFacility(id) {
    window.DivPACSForms.openEditFacility(id, {
      onSaved: (result) => {
        if (result.unchanged) return;
        helpers.toast(`${result.facility.name} was updated.`);
        refreshCurrent();
      },
    });
  }

  function addUser(scope) {
    window.DivPACSForms.openAddUser({
      preselectRole: scope.state.roleCode,
      preselectImagingFacility: scope.imagingFacility?.id ?? null,
      onSaved: (user) => {
        helpers.toast(`${user.displayName} (${user.username}) was added.`);
        $(scope.ids.search).value = '';
        refreshCurrent();
      },
    });
  }

  /** imaging facility: { id, name } to add a role to that imaging facility only; null for a default role (system administrators). */
  function addRole(imagingFacility) {
    window.DivPACSForms.openAddRole({
      imagingFacility,
      onSaved: (role) => {
        helpers.toast(imagingFacility ? `Role ${role.name} was added to ${imagingFacility.name}.` : `Default role ${role.name} was added; imaging facilities created from now on start with it.`);
        refreshCurrent();
      },
    });
  }

  /* ---------- Public API ---------- */

  function init(deps) {
    helpers = deps;
    for (const scope of Object.values(SCOPES)) {
      $(scope.ids.search).addEventListener('input', () => {
        if (scope.state.roles.length) renderUserList(scope);
      });
    }
    $('add-user').addEventListener('click', () => addUser(SCOPES.global));
    $('imaging-facility-add-user').addEventListener('click', () => addUser(SCOPES.imagingFacility));
    $('add-role').addEventListener('click', () => addRole(null));
    $('imaging-facility-add-role').addEventListener('click', () => SCOPES.imagingFacility.imagingFacility && addRole(SCOPES.imagingFacility.imagingFacility));
    $('edit-imaging-facility').addEventListener('click', () => SCOPES.imagingFacility.imagingFacility && openImagingFacility(SCOPES.imagingFacility.imagingFacility.id));
    $('add-imaging-facility').addEventListener('click', () =>
      window.DivPACSForms.openAddImagingFacility({
        onSaved: (h) => {
          helpers.toast(`${h.name} was added.`);
          refreshCurrent();
        },
      })
    );
    $('add-location').addEventListener('click', () =>
      SCOPES.imagingFacility.imagingFacility &&
      window.DivPACSForms.openAddFacility(SCOPES.imagingFacility.imagingFacility, {
        onSaved: (f) => {
          helpers.toast(`${f.name} was added.`);
          refreshCurrent();
        },
      })
    );
  }

  window.DivPACSDirectory = {
    init,
    showUsers: (roleCode) => loadUsers(SCOPES.global, roleCode),
    showRoles: () => loadRoles(SCOPES.global),
    showImagingFacilities,
    showImagingFacility,
  };
})();
