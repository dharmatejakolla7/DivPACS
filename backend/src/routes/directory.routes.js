'use strict';

const express = require('express');
const directory = require('../repositories/directory.repository');
const admin = require('../services/admin.service');
const facilityService = require('../services/facility.service');
const dicomNodeService = require('../services/dicom-node.service');
const facilityRepo = require('../repositories/facility.repository');
const privilegeService = require('../services/privilege.service');
const catalogService = require('../services/catalog.service');
const access = require('../services/access');
const { requireAuth, requirePrivilege, requireSystemAdmin } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');

const { P } = privilegeService;
const can = (...codes) => requirePrivilege(...codes);

const router = express.Router();
const ROLE_CODE = /^[A-Z0-9_]{1,30}$/;

// Every route needs a signed-in user. Route guards only decide whether a screen is reachable at all;
// handlers then limit the data and actions to the imaging facilities where the privilege is held.
router.use(requireAuth);

const badRequest = (res, message) => res.status(400).json({ error: { code: 'BAD_REQUEST', message } });
const notFound = (res, message) => res.status(404).json({ error: { code: 'NOT_FOUND', message } });
const forbidden = (res, message) => res.status(403).json({ error: { code: 'FORBIDDEN', message } });

/** Wraps a handler that takes a positive integer :id; answers 400 for anything else. */
const withId = (label, fn) =>
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!/^\d+$/.test(req.params.id) || id < 1 || id > 2147483647) return badRequest(res, `Invalid ${label} id.`);
    res.set('Cache-Control', 'no-store');
    await fn(id, req, res);
  });

/** Imaging Facility ids where the user may see users (null = all, for a system administrator). */
const userScope = (req) => (req.user.access.systemAdmin ? null : access.imagingFacilitiesWith(req.user.access, P.USERS_ACCESS));

/**
 * Reads the optional ?imagingFacility=<id> filter and intersects it with the imaging facilities the user can see.
 * Returns the imaging-facility-id list to query (null = all), or undefined after answering 400/404 itself.
 */
async function scopedImagingFacilities(req, res) {
  const scope = userScope(req);
  const raw = req.query.imagingFacility;
  if (raw === undefined) return scope;
  if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw) || Number(raw) < 1 || Number(raw) > 2147483647) {
    badRequest(res, 'Invalid imaging facility id.');
    return undefined;
  }
  const id = Number(raw);
  const visible = scope === null ? (await directory.listImagingFacilities()).some((h) => h.id === id) : scope.includes(id);
  if (!visible) {
    notFound(res, 'Imaging Facility not found.');
    return undefined;
  }
  return [id];
}

/**
 * Per-imaging-facility lists and the privileges to view and change each. Order statuses and priorities can be seen by
 * anyone who can open the imaging facility (they are shown on every order); changing them needs ORDER_LISTS_EDIT.
 */
const LIST_PRIVILEGES = {
  'procedure-codes': { view: P.PROCEDURE_CODES_VIEW, edit: P.PROCEDURE_CODES_EDIT, label: 'procedure codes' },
  'diagnosis-codes': { view: P.DIAGNOSIS_CODES_VIEW, edit: P.DIAGNOSIS_CODES_EDIT, label: 'diagnosis codes' },
  'insurance-companies': { view: P.INSURANCE_VIEW, edit: P.INSURANCE_EDIT, label: 'insurance companies' },
  'order-statuses': { view: null, edit: P.ORDER_LISTS_EDIT, label: 'order statuses' },
  'order-priorities': { view: null, edit: P.ORDER_LISTS_EDIT, label: 'order priorities' },
};

// Privileges that let someone open an imaging facility: to see its users, edit it, or see or manage its locations or lists.
const IMAGING_FACILITY_OPENERS = [
  P.USERS_ACCESS,
  P.IMAGING_FACILITIES_ADD,
  P.LOCATIONS_ADD,
  ...new Set(Object.values(LIST_PRIVILEGES).flatMap((l) => [l.view, l.edit]).filter(Boolean)),
];

/** Imaging Facilities the user may open. */
function imagingFacilityScope(req) {
  const a = req.user.access;
  if (a.systemAdmin) return null;
  return [...new Set(IMAGING_FACILITY_OPENERS.flatMap((code) => access.imagingFacilitiesWith(a, code)))];
}

/** Per-imaging-facility action flags for the browser, so it can show only the buttons that will work. */
function imagingFacilityPermissions(req, imagingFacilityId) {
  const a = req.user.access;
  return {
    viewUsers: access.can(a, P.USERS_ACCESS, imagingFacilityId),
    editUsers: access.can(a, P.USERS_EDIT, imagingFacilityId),
    editImagingFacility: access.can(a, P.IMAGING_FACILITIES_ADD, imagingFacilityId),
    manageLocations: access.can(a, P.LOCATIONS_ADD, imagingFacilityId),
    // { procedures: { view, edit }, diagnoses: …, insurance: …, statuses: …, priorities: … }
    lists: Object.fromEntries(
      Object.entries(LIST_TABS).map(([tab, kind]) => [tab, { view: canViewList(req, kind, imagingFacilityId), edit: access.can(a, LIST_PRIVILEGES[kind].edit, imagingFacilityId) }])
    ),
  };
}

const LIST_TABS = { procedures: 'procedure-codes', diagnoses: 'diagnosis-codes', insurance: 'insurance-companies', statuses: 'order-statuses', priorities: 'order-priorities' };

/** Viewing a list needs its view privilege or its edit privilege at that imaging facility (or, with none, opening it). */
function canViewList(req, kind, imagingFacilityId) {
  const { view, edit } = LIST_PRIVILEGES[kind];
  const a = req.user.access;
  return access.can(a, edit, imagingFacilityId) || (view ? access.can(a, view, imagingFacilityId) : canOpenImagingFacility(req, imagingFacilityId));
}

/** True when the user may open this imaging facility (and so read its procedure codes, diagnosis codes and insurers). */
function canOpenImagingFacility(req, imagingFacilityId) {
  return IMAGING_FACILITY_OPENERS.some((code) => access.can(req.user.access, code, imagingFacilityId));
}

/* ---------- Imaging Facilities ---------- */

router.get(
  '/imaging-facilities',
  can(...IMAGING_FACILITY_OPENERS),
  asyncHandler(async (req, res) => {
    const imagingFacilities = await directory.listImagingFacilities(imagingFacilityScope(req));
    res.json({ imagingFacilities: imagingFacilities.map((h) => ({ ...h, permissions: imagingFacilityPermissions(req, h.id) })) });
  })
);

// A new imaging facility is outside every existing imaging facility, so only a system administrator can create one.
router.post(
  '/imaging-facilities',
  requireSystemAdmin,
  asyncHandler(async (req, res) => {
    res.status(201).json({ imagingFacility: await facilityService.createImagingFacility(req.body, req.user) });
  })
);

router.get(
  '/imaging-facilities/:id',
  can(...IMAGING_FACILITY_OPENERS),
  withId('imaging facility', async (id, req, res) => {
    const scope = imagingFacilityScope(req);
    if (scope !== null && !scope.includes(id)) return notFound(res, 'Imaging Facility not found.');
    res.json({ imagingFacility: { ...(await facilityService.getImagingFacility(id)), permissions: imagingFacilityPermissions(req, id) } });
  })
);

router.put(
  '/imaging-facilities/:id',
  can(P.IMAGING_FACILITIES_ADD),
  withId('imaging facility', async (id, req, res) => {
    if (!access.can(req.user.access, P.IMAGING_FACILITIES_ADD, id)) return forbidden(res, 'You cannot edit this imaging facility.');
    res.json(await facilityService.updateImagingFacility(id, req.body, req.user));
  })
);

/* ---------- Locations (each belongs to one imaging facility) ---------- */

const canManageLocations = can(P.LOCATIONS_ADD);

router.get('/modalities', canManageLocations, asyncHandler(async (req, res) => res.json({ modalities: await facilityRepo.listModalities() })));

router.get(
  '/imaging-facilities/:id/locations',
  canManageLocations,
  withId('imaging facility', async (id, req, res) => {
    if (!access.can(req.user.access, P.LOCATIONS_ADD, id)) return notFound(res, 'Imaging Facility not found.');
    await facilityService.getImagingFacility(id);
    res.json({ facilities: await facilityRepo.listFacilities(id) });
  })
);

router.post(
  '/imaging-facilities/:id/locations',
  canManageLocations,
  withId('imaging facility', async (id, req, res) => {
    if (!access.can(req.user.access, P.LOCATIONS_ADD, id)) return forbidden(res, 'You cannot add locations to this imaging facility.');
    res.status(201).json({ facility: await facilityService.createFacility(id, req.body, req.user) });
  })
);

// A center belonging to an imaging facility the user cannot manage answers "not found".
router.get(
  '/locations/:id',
  canManageLocations,
  withId('location', async (id, req, res) => {
    const facility = await facilityService.getFacility(id);
    if (!access.can(req.user.access, P.LOCATIONS_ADD, facility.imagingFacilityId)) return notFound(res, 'Location not found.');
    res.json({ facility });
  })
);

router.put(
  '/locations/:id',
  canManageLocations,
  withId('location', async (id, req, res) => {
    const facility = await facilityService.getFacility(id);
    if (!access.can(req.user.access, P.LOCATIONS_ADD, facility.imagingFacilityId)) return notFound(res, 'Location not found.');
    res.json(await facilityService.updateFacility(id, req.body, req.user));
  })
);

/* ---------- DICOM stations of a location ---------- */

// A location, or a station, belonging to an imaging facility the user cannot manage answers "not found".
const stationRoute = (fn) =>
  withId('DICOM station', async (id, req, res) => {
    const node = await dicomNodeService.getNode(id);
    const location = await facilityService.getFacility(node.locationId);
    if (!access.can(req.user.access, P.LOCATIONS_ADD, location.imagingFacilityId)) return notFound(res, 'DICOM station not found.');
    await fn(node, req, res);
  });

const locationStationRoute = (fn) =>
  withId('location', async (id, req, res) => {
    const location = await facilityService.getFacility(id);
    if (!access.can(req.user.access, P.LOCATIONS_ADD, location.imagingFacilityId)) return notFound(res, 'Location not found.');
    await fn(id, req, res);
  });

router.post(
  '/locations/:id/dicom-nodes/test',
  canManageLocations,
  locationStationRoute(async (id, req, res) => res.json(await dicomNodeService.test(id, req.body)))
);
router.get('/locations/:id/dicom-nodes', canManageLocations, locationStationRoute(async (id, req, res) => res.json({ nodes: await dicomNodeService.list(id) })));
router.post(
  '/locations/:id/dicom-nodes',
  canManageLocations,
  locationStationRoute(async (id, req, res) => res.status(201).json({ node: await dicomNodeService.create(id, req.body, req.user) }))
);
router.put('/dicom-nodes/:id', canManageLocations, stationRoute(async (node, req, res) => res.json({ node: await dicomNodeService.update(node.id, req.body, req.user) })));
router.delete(
  '/dicom-nodes/:id',
  canManageLocations,
  stationRoute(async (node, req, res) => {
    await dicomNodeService.remove(node.id);
    res.status(204).end();
  })
);

/* ---------- Roles ----------
   ?imagingFacility=<id>: that imaging facility's own roles. Without it: the default roles a new imaging facility starts with, with user
   counts across the imaging facilities the user can see. Each service call checks who may change which roles. */

router.get(
  '/roles',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    const scope = await scopedImagingFacilities(req, res);
    if (scope === undefined) return;
    const imagingFacilityId = req.query.imagingFacility !== undefined ? scope[0] : null;
    res.json({ roles: await directory.listRoles({ imagingFacilityId, countImagingFacilityIds: imagingFacilityId ? null : scope }) });
  })
);

// Roles at several imaging facilities at once, for the user form (each imaging facility row offers that imaging facility's roles).
router.get(
  '/imaging-facility-roles',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    const scope = userScope(req);
    const ids = scope === null ? (await directory.listImagingFacilities()).map((h) => h.id) : scope;
    res.json({ rolesByImagingFacility: ids.length ? await directory.rolesByImagingFacility(ids) : {} });
  })
);

router.post(
  '/roles',
  can(P.USERS_EDIT),
  asyncHandler(async (req, res) => {
    res.status(201).json({ role: await admin.createRole(req.body, req.user) });
  })
);

router.get(
  '/roles/:id',
  can(P.USERS_ACCESS),
  withId('role', async (id, req, res) => {
    res.json({ role: await admin.getRoleForEditor(id, req.user) });
  })
);

router.put(
  '/roles/:id',
  can(P.USERS_EDIT),
  withId('role', async (id, req, res) => {
    res.json(await admin.updateRole(id, req.body, req.user));
  })
);

router.delete(
  '/roles/:id',
  can(P.USERS_EDIT),
  withId('role', async (id, req, res) => {
    res.json({ deleted: await admin.deleteRole(id, req.query, req.user) });
  })
);

/* ---------- Users ---------- */

router.get(
  '/users',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    const scope = await scopedImagingFacilities(req, res);
    if (scope === undefined) return;
    const role = req.query.role;
    if (role !== undefined) {
      if (typeof role !== 'string' || !ROLE_CODE.test(role)) return badRequest(res, 'Invalid role code.');
      const at = req.query.imagingFacility !== undefined ? scope[0] : null;
      if (!(await directory.roleExists(role, at))) return notFound(res, `Role ${role} does not exist.`);
    }
    res.json({ users: await directory.listUsers(role ?? null, scope) });
  })
);

router.post(
  '/users',
  can(P.USERS_EDIT),
  asyncHandler(async (req, res) => {
    res.status(201).json({ user: await admin.createUser(req.body, req.user) });
  })
);

router.get(
  '/users/:id',
  can(P.USERS_ACCESS),
  withId('user', async (id, req, res) => {
    res.json({ user: await admin.getUserForEditor(id, req.user) });
  })
);

router.put(
  '/users/:id',
  can(P.USERS_EDIT),
  withId('user', async (id, req, res) => {
    res.json(await admin.updateUser(id, req.body, req.user));
  })
);

router.post(
  '/users/:id/reset-password',
  can(P.USERS_RESET_PASSWORD),
  withId('user', async (id, req, res) => {
    res.json({ reset: await admin.resetPassword(id, req.body, req.user) });
  })
);

router.delete(
  '/users/:id',
  can(P.USERS_DELETE),
  withId('user', async (id, req, res) => {
    res.json({ deleted: await admin.deleteUser(id, req.query, req.user) });
  })
);

/* ---------- Privileges ---------- */

router.get(
  '/privileges',
  can(P.USERS_ACCESS),
  asyncHandler(async (req, res) => {
    res.json({ privileges: await privilegeService.listVisiblePrivileges(req.user) });
  })
);

router.get(
  '/users/:id/privileges',
  can(P.USERS_ACCESS),
  withId('user', async (id, req, res) => {
    res.json(await privilegeService.getUserPrivileges(id, req.user));
  })
);

router.put(
  '/users/:id/privileges',
  can(P.PRIVILEGES_EDIT),
  withId('user', async (id, req, res) => {
    res.json(await privilegeService.setUserPrivileges(id, req.body, req.user));
  })
);

/* ---------- Procedure codes, diagnosis codes, insurance companies (per imaging facility) ---------- */

router.get('/catalog-lookups', can(...IMAGING_FACILITY_OPENERS), (req, res) => res.json(catalogService.lookups()));

// Each list has its own view and edit privilege, checked at the entry's imaging facility. Without the view privilege
// the list answers 403 when the imaging facility can be opened, and "not found" when it cannot.
for (const kind of catalogService.KINDS) {
  const { view, edit, label } = LIST_PRIVILEGES[kind];
  const viewGuard = view ? can(view, edit) : can(...IMAGING_FACILITY_OPENERS);
  const refuse = (req, res, imagingFacilityId, verb) =>
    canOpenImagingFacility(req, imagingFacilityId)
      ? forbidden(res, `You do not have the privilege to ${verb} this imaging facility's ${label}.`)
      : notFound(res, 'Not found.');

  router.get(
    `/imaging-facilities/:id/${kind}`,
    viewGuard,
    withId('imaging facility', async (id, req, res) => {
      if (!canViewList(req, kind, id)) return refuse(req, res, id, 'view');
      res.json({ entries: await catalogService.list(kind, id) });
    })
  );

  router.post(
    `/imaging-facilities/:id/${kind}`,
    can(edit),
    withId('imaging facility', async (id, req, res) => {
      if (!access.can(req.user.access, edit, id)) return refuse(req, res, id, 'change');
      res.status(201).json({ entry: await catalogService.create(kind, id, req.body, req.user) });
    })
  );

  /** Loads an entry and checks the privilege at its imaging facility (null: viewing). Answers the refusal itself. */
  const loadEntry = async (id, req, res, privilege) => {
    const entry = await catalogService.get(kind, id);
    const allowed = privilege ? access.can(req.user.access, privilege, entry.imagingFacilityId) : canViewList(req, kind, entry.imagingFacilityId);
    if (!allowed) {
      refuse(req, res, entry.imagingFacilityId, privilege ? 'change' : 'view');
      return null;
    }
    return entry;
  };

  router.get(
    `/${kind}/:id`,
    viewGuard,
    withId('entry', async (id, req, res) => {
      const entry = await loadEntry(id, req, res, null);
      if (entry) res.json({ entry: { ...entry, canEdit: access.can(req.user.access, edit, entry.imagingFacilityId) } });
    })
  );

  router.put(
    `/${kind}/:id`,
    can(edit),
    withId('entry', async (id, req, res) => {
      if (await loadEntry(id, req, res, edit)) res.json(await catalogService.update(kind, id, req.body, req.user));
    })
  );

  router.delete(
    `/${kind}/:id`,
    can(edit),
    withId('entry', async (id, req, res) => {
      if (await loadEntry(id, req, res, edit)) res.json({ deleted: await catalogService.remove(kind, id, req.query.version) });
    })
  );
}

module.exports = router;
