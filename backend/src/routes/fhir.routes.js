'use strict';

const express = require('express');
const config = require('../config');
const { sql, getPool } = require('../db/pool');
const access = require('../services/access');
const { P } = require('../services/privilege.service');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errors');

/**
 * Read-only FHIR R4 (JSON) over the same data and the same imaging-facility-scoped privileges as the screens:
 * Patient, Organization, ServiceRequest (orders), ImagingStudy (DICOM) and DiagnosticReport (results).
 * Sign in with the session cookie, or send the same token as "Authorization: Bearer <token>".
 */
const router = express.Router();
const FHIR_JSON = 'application/fhir+json; charset=utf-8';
const base = (req) => `${req.protocol}://${req.get('host')}/fhir`;

const outcome = (res, status, code, text) =>
  res.status(status).type(FHIR_JSON).json({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code, diagnostics: text }] });

router.get('/metadata', (req, res) => {
  const resource = (type, params) => ({
    type,
    interaction: [{ code: 'read' }, { code: 'search-type' }],
    searchParam: params.map(([name, t]) => ({ name, type: t })),
  });
  res.type(FHIR_JSON).json({
    resourceType: 'CapabilityStatement',
    status: 'active',
    date: new Date().toISOString(),
    kind: 'instance',
    software: { name: 'DivPACS', version: config.version },
    implementation: { description: 'DivPACS FHIR R4 API', url: base(req) },
    fhirVersion: '4.0.1',
    format: ['json'],
    rest: [
      {
        mode: 'server',
        resource: [
          resource('Patient', [['identifier', 'token'], ['name', 'string'], ['birthdate', 'date']]),
          resource('Organization', [['name', 'string']]),
          resource('ServiceRequest', [['patient', 'reference'], ['identifier', 'token'], ['status', 'token']]),
          resource('ImagingStudy', [['patient', 'reference'], ['identifier', 'token'], ['modality', 'token']]),
          resource('DiagnosticReport', [['patient', 'reference'], ['based-on', 'reference']]),
        ],
      },
    ],
  });
});

router.use((req, res, next) => {
  const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
  if (m) req.cookies = { ...(req.cookies || {}), [config.auth.cookieName]: m[1] };
  next();
});
router.use(requireAuth);

/** SQL fragment limiting an imaging facility column to where the actor holds the privilege. Null = no limit needed. */
function imagingFacilityFilter(actor, code, column) {
  if (actor.access.systemAdmin) return '1 = 1';
  const ids = access.imagingFacilitiesWith(actor.access, code).filter(Number.isInteger);
  return ids.length ? `${column} IN (${ids.join(',')})` : '1 = 0';
}

const count = (req) => Math.min(Math.max(parseInt(req.query._count, 10) || 20, 1), 100);
const refId = (v) => String(v || '').replace(/^.*\//, '');
const iso = (v) => (v ? new Date(v).toISOString() : undefined);
const date = (v) => (v ? new Date(v).toISOString().slice(0, 10) : undefined);
const bigId = (v) => (/^\d{1,15}$/.test(String(v)) ? String(v) : null);

function bundle(req, type, resources, total) {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    total,
    link: [{ relation: 'self', url: `${base(req)}${req.originalUrl.replace(/^\/fhir/, '')}` }],
    entry: resources.map((r) => ({ fullUrl: `${base(req)}/${type}/${r.id}`, resource: r, search: { mode: 'match' } })),
  };
}

const compact = (o) => JSON.parse(JSON.stringify(o));

const toPatient = (r, issuers) =>
  compact({
    resourceType: 'Patient',
    id: String(r.InternalPatientId),
    identifier: [{ use: 'usual', system: `urn:divpacs:issuer:${r.IssuerOfPatientId}`, value: r.PatientId }],
    active: true,
    name: [{ use: 'official', family: r.LastName, given: [r.FirstName, r.MiddleName].filter(Boolean), prefix: r.Prefix ? [r.Prefix] : undefined, suffix: r.Suffix ? [r.Suffix] : undefined }],
    telecom: [
      r.HomePhone && { system: 'phone', value: r.HomePhone, use: 'home' },
      r.MobilePhone && { system: 'phone', value: r.MobilePhone, use: 'mobile' },
      r.Email && { system: 'email', value: r.Email },
    ].filter(Boolean),
    gender: { M: 'male', F: 'female', O: 'other', U: 'unknown' }[String(r.Sex || '').charAt(0).toUpperCase()] || 'unknown',
    birthDate: date(r.DateOfBirth),
    address: r.AddressLine1 || r.City
      ? [{ line: [r.AddressLine1, r.AddressLine2].filter(Boolean), city: r.City, state: r.StateProvince, postalCode: r.PostalCode, country: r.Country }]
      : undefined,
    managingOrganization: issuers?.[r.IssuerOfPatientId] ? { reference: `Organization/${issuers[r.IssuerOfPatientId]}` } : undefined,
  });

const toOrganization = (r) =>
  compact({
    resourceType: 'Organization',
    id: String(r.ImagingFacilityId),
    identifier: [{ system: 'urn:divpacs:issuer', value: r.IssuerOfPatientId }],
    active: Boolean(r.IsActive),
    name: r.ImagingFacilityName,
    telecom: [r.ContactPhone && { system: 'phone', value: r.ContactPhone }, r.ContactEmail && { system: 'email', value: r.ContactEmail }].filter(Boolean),
    address: r.AddressLine1 ? [{ line: [r.AddressLine1, r.AddressLine2].filter(Boolean), city: r.City, state: r.StateProvince, postalCode: r.PostalCode, country: r.Country }] : undefined,
  });

const REQUEST_STATUS = { ORDERED: 'active', SCHEDULED: 'active', ARRIVED: 'active', IN_PROGRESS: 'active', COMPLETED: 'completed', REPORTED: 'completed', CANCELLED: 'revoked' };
const REQUEST_PRIORITY = { STAT: 'stat', ASAP: 'asap' };

const toServiceRequest = (r) =>
  compact({
    resourceType: 'ServiceRequest',
    id: String(r.InternalOrderId),
    identifier: [{ type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'ACSN' }] }, value: r.AccessionNumber }],
    status: REQUEST_STATUS[r.StatusCode] || 'unknown',
    intent: 'order',
    category: [{ coding: [{ system: 'http://snomed.info/sct', code: '363679005', display: 'Imaging' }] }],
    priority: REQUEST_PRIORITY[r.PriorityCode] || 'routine',
    code: r.ProcedureCode ? { coding: [{ system: r.CodeSystem || 'urn:divpacs:procedure', code: r.ProcedureCode, display: r.ProcedureDescription }], text: r.OrderDescription || r.ProcedureDescription } : r.OrderDescription ? { text: r.OrderDescription } : undefined,
    subject: { reference: `Patient/${r.InternalPatientId}` },
    authoredOn: iso(r.OrderDateTime),
    occurrenceDateTime: iso(r.StudyDateTime),
    requester: undefined,
    performer: [{ reference: `Organization/${r.ImagingFacilityId}`, display: r.LocationName || undefined }],
    reasonCode: r.DiagnosisCode ? [{ coding: [{ code: r.DiagnosisCode, display: r.DiagnosisDescription }] }] : undefined,
    note: r.ClinicalNotes ? [{ text: r.ClinicalNotes }] : undefined,
  });

const toImagingStudy = (r, series) =>
  compact({
    resourceType: 'ImagingStudy',
    id: String(r.InternalDicomStudyId),
    identifier: [
      { system: 'urn:dicom:uid', value: `urn:oid:${r.StudyInstanceUID}` },
      r.AccessionNumber && { type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'ACSN' }] }, value: r.AccessionNumber },
    ].filter(Boolean),
    status: 'available',
    modality: String(r.Modalities || '').split('\\').filter(Boolean).map((m) => ({ system: 'http://dicom.nema.org/resources/ontology/DCM', code: m })),
    subject: { reference: `Patient/${r.InternalPatientId}` },
    started: iso(r.StudyDateTime),
    basedOn: r.InternalOrderId ? [{ reference: `ServiceRequest/${r.InternalOrderId}` }] : undefined,
    description: r.StudyDescription || undefined,
    numberOfSeries: r.NumberOfSeries,
    numberOfInstances: r.NumberOfInstances,
    series: series?.map((s) => ({
      uid: s.SeriesInstanceUID,
      number: s.SeriesNumber ?? undefined,
      modality: s.Modality ? { system: 'http://dicom.nema.org/resources/ontology/DCM', code: s.Modality } : undefined,
      description: s.SeriesDescription || undefined,
      numberOfInstances: s.NumberOfInstances,
      bodySite: s.BodyPartExamined ? { display: s.BodyPartExamined } : undefined,
      instance: s.instances.map((i) => ({ uid: i.SOPInstanceUID, sopClass: { system: 'urn:ietf:rfc:3986', code: `urn:oid:${i.SOPClassUID}` }, number: i.InstanceNumber ?? undefined })),
    })),
  });

const REPORT_STATUS = { F: 'final', P: 'preliminary', C: 'corrected', A: 'amended', R: 'partial', X: 'cancelled', S: 'registered', O: 'registered', I: 'registered', Y: 'unknown', Z: 'unknown' };

const toDiagnosticReport = (r) =>
  compact({
    resourceType: 'DiagnosticReport',
    id: String(r.InternalResultId),
    status: REPORT_STATUS[r.ResultStatus] || 'unknown',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0074', code: 'RAD' }] }],
    code: { text: r.ResultTitle || 'Radiology report' },
    subject: { reference: `Patient/${r.InternalPatientId}` },
    basedOn: [{ reference: `ServiceRequest/${r.InternalOrderId}` }],
    effectiveDateTime: iso(r.ResultDateTime),
    issued: iso(r.ReceivedAt),
    performer: r.ResultingPhysician ? [{ display: r.ResultingPhysician }] : undefined,
    conclusion: r.ResultText || undefined,
  });

async function issuerMap(pool) {
  const r = await pool.request().query('SELECT ImagingFacilityId, IssuerOfPatientId FROM dbo.ImagingFacilities');
  return Object.fromEntries(r.recordset.map((h) => [h.IssuerOfPatientId, String(h.ImagingFacilityId)]));
}

const like = (v) => `%${String(v).replace(/[%_[]/g, '[$&]').slice(0, 100)}%`;

// ---- Patient ----
const PATIENT_SCOPE = (actor) => {
  if (actor.access.systemAdmin) return '1 = 1';
  const ids = access.imagingFacilitiesWith(actor.access, P.PATIENTS_ACCESS).filter(Number.isInteger);
  return ids.length ? `EXISTS (SELECT 1 FROM dbo.PatientImagingFacilities ph WHERE ph.InternalPatientId = p.InternalPatientId AND ph.ImagingFacilityId IN (${ids.join(',')}))` : '1 = 0';
};

router.get(
  '/Patient',
  asyncHandler(async (req, res) => {
    const pool = await getPool();
    const rq = pool.request();
    const where = [PATIENT_SCOPE(req.user)];
    if (req.query.identifier) {
      rq.input('Id', sql.NVarChar(64), String(req.query.identifier).replace(/^.*\|/, ''));
      where.push('p.PatientId = @Id');
    }
    if (req.query.name) {
      rq.input('N', sql.NVarChar(102), like(req.query.name));
      where.push('(p.LastName LIKE @N OR p.FirstName LIKE @N)');
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.birthdate || '')) {
      rq.input('B', sql.Date, req.query.birthdate);
      where.push('p.DateOfBirth = @B');
    }
    const clause = `FROM dbo.Patients p WHERE ${where.join(' AND ')}`;
    const total = (await rq.query(`SELECT COUNT(*) AS n ${clause}`)).recordset[0].n;
    const rows = (await rq.query(`SELECT p.* ${clause} ORDER BY p.InternalPatientId OFFSET 0 ROWS FETCH NEXT ${count(req)} ROWS ONLY`)).recordset;
    const issuers = await issuerMap(pool);
    res.type(FHIR_JSON).json(bundle(req, 'Patient', rows.map((r) => toPatient(r, issuers)), total));
  })
);

router.get(
  '/Patient/:id',
  asyncHandler(async (req, res) => {
    const id = bigId(req.params.id);
    const pool = await getPool();
    const r = id && (await pool.request().input('Id', sql.BigInt, id).query(`SELECT p.* FROM dbo.Patients p WHERE p.InternalPatientId = @Id AND ${PATIENT_SCOPE(req.user)}`)).recordset[0];
    if (!r) return outcome(res, 404, 'not-found', 'Patient not found.');
    res.type(FHIR_JSON).json(toPatient(r, await issuerMap(pool)));
  })
);

// ---- Organization ----
router.get(
  '/Organization',
  asyncHandler(async (req, res) => {
    const ids = req.user.access.systemAdmin ? null : Object.keys(req.user.access.byImagingFacility || {}).map(Number).filter(Number.isInteger);
    const pool = await getPool();
    const rq = pool.request();
    const where = [ids ? (ids.length ? `ImagingFacilityId IN (${ids.join(',')})` : '1 = 0') : '1 = 1'];
    if (req.query.name) {
      rq.input('N', sql.NVarChar(102), like(req.query.name));
      where.push('ImagingFacilityName LIKE @N');
    }
    const rows = (await rq.query(`SELECT * FROM dbo.ImagingFacilities WHERE ${where.join(' AND ')} ORDER BY ImagingFacilityName`)).recordset;
    res.type(FHIR_JSON).json(bundle(req, 'Organization', rows.map(toOrganization), rows.length));
  })
);

router.get(
  '/Organization/:id',
  asyncHandler(async (req, res) => {
    const id = bigId(req.params.id);
    const r = id && (await (await getPool()).request().input('Id', sql.Int, id).query('SELECT * FROM dbo.ImagingFacilities WHERE ImagingFacilityId = @Id')).recordset[0];
    const mine = r && (req.user.access.systemAdmin || Object.keys(req.user.access.byImagingFacility || {}).includes(String(r.ImagingFacilityId)));
    if (!mine) return outcome(res, 404, 'not-found', 'Organization not found.');
    res.type(FHIR_JSON).json(toOrganization(r));
  })
);

// ---- ServiceRequest ----
const ORDER_SELECT = `
  SELECT o.*, st.StatusCode, pr.PriorityCode, pc.Code AS ProcedureCode, pc.CodeSystem, pc.Description AS ProcedureDescription,
         dc.Code AS DiagnosisCode, dc.Description AS DiagnosisDescription
  FROM dbo.Orders o
  JOIN dbo.OrderStatuses st ON st.OrderStatusId = o.OrderStatusId
  JOIN dbo.OrderPriorities pr ON pr.OrderPriorityId = o.OrderPriorityId
  LEFT JOIN dbo.ProcedureCodes pc ON pc.ProcedureCodeId = o.ProcedureCodeId
  LEFT JOIN dbo.DiagnosisCodes dc ON dc.DiagnosisCodeId = o.DiagnosisCodeId`;

router.get(
  '/ServiceRequest',
  asyncHandler(async (req, res) => {
    const rq = (await getPool()).request();
    const where = [imagingFacilityFilter(req.user, P.ORDERS_ACCESS, 'o.ImagingFacilityId')];
    if (req.query.patient) {
      const id = bigId(refId(req.query.patient));
      if (!id) return outcome(res, 400, 'invalid', 'patient must be a Patient id.');
      rq.input('Pt', sql.BigInt, id);
      where.push('o.InternalPatientId = @Pt');
    }
    if (req.query.identifier) {
      rq.input('A', sql.NVarChar(16), String(req.query.identifier).replace(/^.*\|/, '').slice(0, 16));
      where.push('o.AccessionNumber = @A');
    }
    if (req.query.status) {
      const codes = Object.entries(REQUEST_STATUS).filter(([, v]) => v === req.query.status).map(([k]) => `'${k}'`);
      where.push(codes.length ? `st.StatusCode IN (${codes.join(',')})` : '1 = 0');
    }
    const clause = where.join(' AND ');
    const total = (await rq.query(`SELECT COUNT(*) AS n FROM dbo.Orders o JOIN dbo.OrderStatuses st ON st.OrderStatusId = o.OrderStatusId WHERE ${clause}`)).recordset[0].n;
    const rows = (await rq.query(`${ORDER_SELECT} WHERE ${clause} ORDER BY o.InternalOrderId DESC OFFSET 0 ROWS FETCH NEXT ${count(req)} ROWS ONLY`)).recordset;
    res.type(FHIR_JSON).json(bundle(req, 'ServiceRequest', rows.map(toServiceRequest), total));
  })
);

router.get(
  '/ServiceRequest/:id',
  asyncHandler(async (req, res) => {
    const id = bigId(req.params.id);
    const r = id && (await (await getPool()).request().input('Id', sql.BigInt, id).query(`${ORDER_SELECT} WHERE o.InternalOrderId = @Id AND ${imagingFacilityFilter(req.user, P.ORDERS_ACCESS, 'o.ImagingFacilityId')}`)).recordset[0];
    if (!r) return outcome(res, 404, 'not-found', 'ServiceRequest not found.');
    res.type(FHIR_JSON).json(toServiceRequest(r));
  })
);

// ---- ImagingStudy ----
router.get(
  '/ImagingStudy',
  asyncHandler(async (req, res) => {
    const rq = (await getPool()).request();
    const where = [imagingFacilityFilter(req.user, P.IMAGES_VIEW, 's.ImagingFacilityId')];
    if (req.query.patient) {
      const id = bigId(refId(req.query.patient));
      if (!id) return outcome(res, 400, 'invalid', 'patient must be a Patient id.');
      rq.input('Pt', sql.BigInt, id);
      where.push('s.InternalPatientId = @Pt');
    }
    if (req.query.identifier) {
      rq.input('I', sql.VarChar(80), String(req.query.identifier).replace(/^.*[|:]/, '').slice(0, 64));
      where.push('(s.StudyInstanceUID = @I OR s.AccessionNumber = @I)');
    }
    if (/^[A-Za-z]{1,8}$/.test(req.query.modality || '')) {
      rq.input('M', sql.VarChar(10), `%${String(req.query.modality).toUpperCase()}%`);
      where.push('s.Modalities LIKE @M');
    }
    const clause = `FROM dbo.DicomStudies s WHERE ${where.join(' AND ')}`;
    const total = (await rq.query(`SELECT COUNT(*) AS n ${clause}`)).recordset[0].n;
    const rows = (await rq.query(`SELECT s.* ${clause} ORDER BY s.InternalDicomStudyId DESC OFFSET 0 ROWS FETCH NEXT ${count(req)} ROWS ONLY`)).recordset;
    res.type(FHIR_JSON).json(bundle(req, 'ImagingStudy', rows.map((r) => toImagingStudy(r)), total));
  })
);

router.get(
  '/ImagingStudy/:id',
  asyncHandler(async (req, res) => {
    const id = bigId(req.params.id);
    const pool = await getPool();
    const r = id && (await pool.request().input('Id', sql.BigInt, id).query(`SELECT s.* FROM dbo.DicomStudies s WHERE s.InternalDicomStudyId = @Id AND ${imagingFacilityFilter(req.user, P.IMAGES_VIEW, 's.ImagingFacilityId')}`)).recordset[0];
    if (!r) return outcome(res, 404, 'not-found', 'ImagingStudy not found.');
    const series = (await pool.request().input('Id', sql.BigInt, id).query('SELECT * FROM dbo.DicomSeries WHERE InternalDicomStudyId = @Id ORDER BY SeriesNumber, InternalSeriesId')).recordset;
    const instances = (await pool.request().input('Id', sql.BigInt, id).query('SELECT * FROM dbo.DicomInstances WHERE InternalDicomStudyId = @Id ORDER BY InstanceNumber, InternalInstanceId')).recordset;
    for (const s of series) s.instances = instances.filter((i) => String(i.InternalSeriesId) === String(s.InternalSeriesId));
    res.type(FHIR_JSON).json(toImagingStudy(r, series));
  })
);

// ---- DiagnosticReport ----
const REPORT_COLS = 'r.InternalResultId, r.InternalOrderId, r.InternalPatientId, r.ResultStatus, r.ResultTitle, r.ResultText, r.ResultDateTime, r.ReceivedAt, r.ResultingPhysician';

router.get(
  '/DiagnosticReport',
  asyncHandler(async (req, res) => {
    const rq = (await getPool()).request();
    const where = [imagingFacilityFilter(req.user, P.ORDER_RESULTS_VIEW, 'r.ImagingFacilityId')];
    for (const [param, input] of [['patient', 'InternalPatientId'], ['based-on', 'InternalOrderId']]) {
      if (req.query[param]) {
        const id = bigId(refId(req.query[param]));
        if (!id) return outcome(res, 400, 'invalid', `${param} must be a resource id.`);
        rq.input(input, sql.BigInt, id);
        where.push(`r.${input} = @${input}`);
      }
    }
    const clause = `FROM dbo.OrderResults r WHERE ${where.join(' AND ')}`;
    const total = (await rq.query(`SELECT COUNT(*) AS n ${clause}`)).recordset[0].n;
    const rows = (await rq.query(`SELECT ${REPORT_COLS} ${clause} ORDER BY r.InternalResultId DESC OFFSET 0 ROWS FETCH NEXT ${count(req)} ROWS ONLY`)).recordset;
    res.type(FHIR_JSON).json(bundle(req, 'DiagnosticReport', rows.map(toDiagnosticReport), total));
  })
);

router.get(
  '/DiagnosticReport/:id',
  asyncHandler(async (req, res) => {
    const id = bigId(req.params.id);
    const r = id && (await (await getPool()).request().input('Id', sql.BigInt, id).query(`SELECT ${REPORT_COLS} FROM dbo.OrderResults r WHERE r.InternalResultId = @Id AND ${imagingFacilityFilter(req.user, P.ORDER_RESULTS_VIEW, 'r.ImagingFacilityId')}`)).recordset[0];
    if (!r) return outcome(res, 404, 'not-found', 'DiagnosticReport not found.');
    res.type(FHIR_JSON).json(toDiagnosticReport(r));
  })
);

router.use((req, res) => outcome(res, 404, 'not-supported', 'This resource or operation is not supported. See /fhir/metadata.'));

module.exports = router;
