'use strict';

const fs = require('fs');
const path = require('path');
const dicomParser = require('dicom-parser');
const { sql, getPool } = require('../db/pool');
const config = require('../config');
const access = require('./access');
const { P } = require('./privilege.service');
const { HttpError } = require('../utils/http-errors');
const logger = require('../utils/logger');

const UID = /^[0-9.]{1,64}$/;
const notFound = () => new HttpError(404, 'NOT_FOUND', 'Study not found.');
const forbidden = (message) => new HttpError(403, 'FORBIDDEN', message);

const str = (ds, tag) => {
  const v = ds.string(tag);
  return v ? v.trim() : null;
};
const int = (ds, tag) => {
  const v = ds.intString(tag);
  return Number.isInteger(v) ? v : null;
};

function dicomDateTime(date, time) {
  if (!/^\d{8}$/.test(date || '')) return null;
  const t = /^\d{4,6}/.test(time || '') ? time.padEnd(6, '0').slice(0, 6) : '000000';
  return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`;
}

/** The metadata DivPACS keeps from one DICOM file, or throws a 400 when it is not a usable DICOM instance. */
function readMetadata(buffer) {
  let ds;
  try {
    ds = dicomParser.parseDicom(buffer, { untilTag: 'x7fe00010' });
  } catch {
    throw new HttpError(400, 'NOT_DICOM', 'The file is not a DICOM image.');
  }
  const meta = {
    studyUid: str(ds, 'x0020000d'),
    seriesUid: str(ds, 'x0020000e'),
    sopUid: str(ds, 'x00080018'),
    sopClassUid: str(ds, 'x00080016'),
    transferSyntax: str(ds, 'x00020010'),
    accession: str(ds, 'x00080050'),
    patientName: str(ds, 'x00100010'),
    patientId: str(ds, 'x00100020'),
    studyDateTime: dicomDateTime(str(ds, 'x00080020'), str(ds, 'x00080030')),
    studyDescription: str(ds, 'x00081030'),
    referring: str(ds, 'x00080090'),
    modality: str(ds, 'x00080060'),
    seriesDescription: str(ds, 'x0008103e'),
    bodyPart: str(ds, 'x00180015'),
    seriesNumber: int(ds, 'x00200011'),
    instanceNumber: int(ds, 'x00200013'),
    rows: ds.uint16('x00280010') ?? null,
    columns: ds.uint16('x00280011') ?? null,
    frames: int(ds, 'x00280008'),
  };
  for (const key of ['studyUid', 'seriesUid', 'sopUid']) {
    if (!meta[key] || !UID.test(meta[key])) throw new HttpError(400, 'NOT_DICOM', 'The file has no valid study, series or instance UID.');
  }
  return meta;
}

// One file at a time: two instances of a new study must not both try to create it.
let queue = Promise.resolve();
const serial = (job) => {
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
};

/** Imaging Facility ids where the actor holds the privilege (null = every imaging facility, for a system administrator). */
function scope(actor, code) {
  if (actor.access.systemAdmin) return null;
  return access.imagingFacilitiesWith(actor.access, code);
}

const inList = (ids) => (ids.length ? ids.map(Number).filter(Number.isInteger).join(',') : 'NULL');

/**
 * Stores one DICOM file for an imaging facility. Returns { status: 'stored' | 'duplicate', studyId, matched }.
 * The patient is found by the file's Patient ID within the imaging facility's issuer; the order by Accession Number.
 */
function ingest(actor, imagingFacilityId, buffer) {
  if (!access.can(actor.access, P.IMAGES_UPLOAD, imagingFacilityId)) throw forbidden('You do not have the "Can upload images" privilege at this imaging facility.');
  const meta = readMetadata(buffer);
  return serial(() => ingestOne(actor, imagingFacilityId, buffer, meta));
}

async function ingestOne(actor, imagingFacilityId, buffer, m) {
  const pool = await getPool();
  const imagingFacility = (await pool.request().input('H', sql.Int, imagingFacilityId).query('SELECT IssuerOfPatientId FROM dbo.ImagingFacilities WHERE ImagingFacilityId = @H')).recordset[0];
  if (!imagingFacility) throw new HttpError(404, 'NOT_FOUND', 'Imaging Facility not found.');

  const dup = await pool.request().input('U', sql.VarChar(64), m.sopUid).query('SELECT i.InternalDicomStudyId FROM dbo.DicomInstances i WHERE i.SOPInstanceUID = @U');
  if (dup.recordset.length) return { status: 'duplicate', studyId: Number(dup.recordset[0].InternalDicomStudyId) };

  const existing = (
    await pool
      .request()
      .input('U', sql.VarChar(64), m.studyUid)
      .query('SELECT InternalDicomStudyId, ImagingFacilityId, InternalOrderId, InternalPatientId FROM dbo.DicomStudies WHERE StudyInstanceUID = @U')
  ).recordset[0];
  if (existing && existing.ImagingFacilityId !== imagingFacilityId) throw new HttpError(409, 'CONFLICT', 'This study already belongs to another imaging facility.');

  let order = null;
  if (m.accession) {
    order = (
      await pool
        .request()
        .input('H', sql.Int, imagingFacilityId)
        .input('A', sql.NVarChar(16), m.accession)
        .query('SELECT InternalOrderId, InternalPatientId FROM dbo.Orders WHERE ImagingFacilityId = @H AND AccessionNumber = @A')
    ).recordset[0];
  }
  let patientId = existing ? existing.InternalPatientId : order ? order.InternalPatientId : null;
  if (!patientId && m.patientId) {
    const p = (
      await pool
        .request()
        .input('I', sql.NVarChar(64), imagingFacility.IssuerOfPatientId)
        .input('P', sql.NVarChar(64), m.patientId)
        .query('SELECT InternalPatientId FROM dbo.Patients WHERE IssuerOfPatientId = @I AND PatientId = @P')
    ).recordset[0];
    patientId = p ? p.InternalPatientId : null;
  }
  if (!patientId) {
    throw new HttpError(422, 'NO_PATIENT', `No patient with ID "${m.patientId || ''}" at this imaging facility. Register the patient (or order the study) first.`);
  }

  const dir = path.join(config.paths.dicomDir, String(imagingFacilityId), m.studyUid, m.seriesUid);
  const file = path.join(dir, `${m.sopUid}.dcm`);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(file, buffer);

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    const req = () => new sql.Request(tx);
    let studyId;
    if (existing) {
      studyId = Number(existing.InternalDicomStudyId);
      if (!existing.InternalOrderId && order) {
        await req()
          .input('Id', sql.BigInt, studyId)
          .input('O', sql.BigInt, order.InternalOrderId)
          .input('Acc', sql.NVarChar(16), m.accession ? m.accession.slice(0, 16) : null)
          .input('Actor', sql.Int, actor.id)
          .query(`UPDATE dbo.DicomStudies SET InternalOrderId = @O, MatchStatus = 'MATCHED', AccessionNumber = COALESCE(AccessionNumber, @Acc),
                  UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @Actor WHERE InternalDicomStudyId = @Id`);
      }
    } else {
      const r = await req()
        .input('H', sql.Int, imagingFacilityId)
        .input('Pt', sql.BigInt, patientId)
        .input('O', sql.BigInt, order ? order.InternalOrderId : null)
        .input('Uid', sql.VarChar(64), m.studyUid)
        .input('Acc', sql.NVarChar(16), m.accession ? m.accession.slice(0, 16) : null)
        .input('Dt', sql.VarChar(19), m.studyDateTime)
        .input('Desc', sql.NVarChar(300), m.studyDescription)
        .input('Ref', sql.NVarChar(200), m.referring)
        .input('Nm', sql.NVarChar(200), m.patientName)
        .input('Pid', sql.NVarChar(64), m.patientId)
        .input('Match', sql.VarChar(10), order ? 'MATCHED' : 'UNMATCHED')
        .input('Actor', sql.Int, actor.id).query(`
          INSERT INTO dbo.DicomStudies (ImagingFacilityId, InternalPatientId, InternalOrderId, StudyInstanceUID, AccessionNumber, StudyDateTime, StudyDescription,
                                        ReferringPhysician, DicomPatientName, DicomPatientId, MatchStatus, CreatedBy, LASTUPDATEUSERID)
          VALUES (@H, @Pt, @O, @Uid, @Acc, TRY_CONVERT(DATETIME2(0), @Dt, 126), @Desc, @Ref, @Nm, @Pid, @Match, @Actor, @Actor);
          SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS InternalDicomStudyId`);
      studyId = Number(r.recordset[0].InternalDicomStudyId);
    }

    let series = (await req().input('U', sql.VarChar(64), m.seriesUid).query('SELECT InternalSeriesId FROM dbo.DicomSeries WHERE SeriesInstanceUID = @U')).recordset[0];
    let newSeries = false;
    if (!series) {
      series = (
        await req()
          .input('S', sql.BigInt, studyId)
          .input('U', sql.VarChar(64), m.seriesUid)
          .input('N', sql.Int, m.seriesNumber)
          .input('M', sql.VarChar(16), m.modality)
          .input('D', sql.NVarChar(200), m.seriesDescription)
          .input('B', sql.NVarChar(64), m.bodyPart)
          .query(`INSERT INTO dbo.DicomSeries (InternalDicomStudyId, SeriesInstanceUID, SeriesNumber, Modality, SeriesDescription, BodyPartExamined)
                  VALUES (@S, @U, @N, @M, @D, @B);
                  SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS InternalSeriesId`)
      ).recordset[0];
      newSeries = true;
    }
    const seriesId = Number(series.InternalSeriesId);

    await req()
      .input('Se', sql.BigInt, seriesId)
      .input('St', sql.BigInt, studyId)
      .input('U', sql.VarChar(64), m.sopUid)
      .input('C', sql.VarChar(64), m.sopClassUid)
      .input('N', sql.Int, m.instanceNumber)
      .input('R', sql.Int, m.rows)
      .input('Co', sql.Int, m.columns)
      .input('F', sql.Int, m.frames)
      .input('T', sql.VarChar(64), m.transferSyntax)
      .input('P', sql.NVarChar(500), file)
      .input('Z', sql.BigInt, buffer.length)
      .query(`INSERT INTO dbo.DicomInstances (InternalSeriesId, InternalDicomStudyId, SOPInstanceUID, SOPClassUID, InstanceNumber, ImageRows, ImageColumns,
                                              NumberOfFrames, TransferSyntaxUID, FilePath, FileSize)
              VALUES (@Se, @St, @U, @C, @N, @R, @Co, @F, @T, @P, @Z)`);

    await req().input('Se', sql.BigInt, seriesId).query('UPDATE dbo.DicomSeries SET NumberOfInstances = NumberOfInstances + 1 WHERE InternalSeriesId = @Se');
    await req()
      .input('St', sql.BigInt, studyId)
      .input('Z', sql.BigInt, buffer.length)
      .input('NS', sql.Int, newSeries ? 1 : 0)
      .query(`UPDATE dbo.DicomStudies
              SET NumberOfInstances = NumberOfInstances + 1, NumberOfSeries = NumberOfSeries + @NS, TotalBytes = TotalBytes + @Z,
                  Modalities = (SELECT STRING_AGG(Modality, '\\') FROM (SELECT DISTINCT Modality FROM dbo.DicomSeries WHERE InternalDicomStudyId = @St AND Modality IS NOT NULL) x)
              WHERE InternalDicomStudyId = @St`);
    await tx.commit();
    return { status: 'stored', studyId, matched: Boolean(existing?.InternalOrderId || order) };
  } catch (err) {
    try {
      await tx.rollback();
    } catch {
      /* already rolled back */
    }
    await fs.promises.unlink(file).catch(() => {});
    throw err;
  }
}

const STUDY_SELECT = `
  s.InternalDicomStudyId AS id, s.ImagingFacilityId AS imagingFacilityId, h.ImagingFacilityName AS imagingFacilityName, s.InternalPatientId AS internalPatientId,
  p.PatientId AS patientId, p.LastName AS lastName, p.FirstName AS firstName, p.DateOfBirth AS dateOfBirth, p.Sex AS sex,
  s.InternalOrderId AS internalOrderId, s.StudyInstanceUID AS studyInstanceUid, s.AccessionNumber AS accessionNumber,
  s.StudyDateTime AS studyDateTime, s.StudyDescription AS studyDescription, s.ReferringPhysician AS referringPhysician,
  s.Modalities AS modalities, s.NumberOfSeries AS numberOfSeries, s.NumberOfInstances AS numberOfInstances, s.TotalBytes AS totalBytes,
  s.MatchStatus AS matchStatus, s.ReceivedAt AS receivedAt`;
const STUDY_FROM = `
  FROM dbo.DicomStudies s
  JOIN dbo.ImagingFacilities h ON h.ImagingFacilityId = s.ImagingFacilityId
  JOIN dbo.Patients p ON p.InternalPatientId = s.InternalPatientId`;

const row = (r) => ({ ...r, id: Number(r.id), internalPatientId: Number(r.internalPatientId), internalOrderId: r.internalOrderId == null ? null : Number(r.internalOrderId), totalBytes: Number(r.totalBytes) });

/** Studies at the imaging facilities where the actor holds IMAGES_VIEW. */
async function list(actor, query) {
  const imagingFacilities = scope(actor, P.IMAGES_VIEW);
  if (imagingFacilities && !imagingFacilities.length) throw forbidden('You do not have the "Can view images" privilege.');
  const pool = await getPool();
  const req = pool.request();
  const where = [];
  if (imagingFacilities) where.push(`s.ImagingFacilityId IN (${inList(imagingFacilities)})`);
  const imagingFacilityId = Number(query.imagingFacilityId);
  if (Number.isInteger(imagingFacilityId) && imagingFacilityId > 0) where.push(`s.ImagingFacilityId = ${imagingFacilityId}`);
  const orderId = Number(query.orderId);
  if (Number.isInteger(orderId) && orderId > 0) where.push(`s.InternalOrderId = ${orderId}`);
  const q = String(query.q || '').trim().slice(0, 100);
  if (q) {
    req.input('Q', sql.NVarChar(102), `%${q.replace(/[%_[]/g, '[$&]')}%`);
    where.push(`(p.LastName LIKE @Q OR p.FirstName LIKE @Q OR p.PatientId LIKE @Q OR s.AccessionNumber LIKE @Q OR s.StudyDescription LIKE @Q)`);
  }
  if (/^[A-Z]{1,8}$/i.test(query.modality || '')) {
    req.input('Mo', sql.VarChar(10), `%${String(query.modality).toUpperCase()}%`);
    where.push('s.Modalities LIKE @Mo');
  }
  if (['MATCHED', 'UNMATCHED'].includes(query.matchStatus)) where.push(`s.MatchStatus = '${query.matchStatus}'`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(query.from || '')) {
    req.input('From', sql.VarChar(10), query.from);
    where.push('s.ReceivedAt >= TRY_CONVERT(DATETIMEOFFSET, @From)');
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(query.to || '')) {
    req.input('To', sql.VarChar(10), query.to);
    where.push('s.ReceivedAt < DATEADD(DAY, 1, TRY_CONVERT(DATETIMEOFFSET, @To))');
  }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await req.query(`SELECT COUNT(*) AS n ${STUDY_FROM} ${clause}`)).recordset[0].n;
  const rows = (await req.query(`SELECT ${STUDY_SELECT} ${STUDY_FROM} ${clause} ORDER BY s.ReceivedAt DESC, s.InternalDicomStudyId DESC OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`)).recordset;
  return { studies: rows.map(row), total, limit, offset };
}

async function load(actor, id, code) {
  const pool = await getPool();
  const r = (await pool.request().input('Id', sql.BigInt, id).query(`SELECT ${STUDY_SELECT} ${STUDY_FROM} WHERE s.InternalDicomStudyId = @Id`)).recordset[0];
  if (!r || !access.can(actor.access, code, r.imagingFacilityId)) throw notFound();
  return row(r);
}

async function get(actor, id) {
  const study = await load(actor, id, P.IMAGES_VIEW);
  const pool = await getPool();
  const series = (
    await pool.request().input('Id', sql.BigInt, id).query(`
      SELECT InternalSeriesId AS id, SeriesInstanceUID AS seriesInstanceUid, SeriesNumber AS seriesNumber, Modality AS modality,
             SeriesDescription AS seriesDescription, BodyPartExamined AS bodyPart, NumberOfInstances AS numberOfInstances
      FROM dbo.DicomSeries WHERE InternalDicomStudyId = @Id ORDER BY SeriesNumber, InternalSeriesId`)
  ).recordset;
  const instances = (
    await pool.request().input('Id', sql.BigInt, id).query(`
      SELECT InternalInstanceId AS id, InternalSeriesId AS seriesId, SOPInstanceUID AS sopInstanceUid, InstanceNumber AS instanceNumber,
             ImageRows AS imageRows, ImageColumns AS imageColumns, NumberOfFrames AS numberOfFrames, TransferSyntaxUID AS transferSyntax, FileSize AS fileSize
      FROM dbo.DicomInstances WHERE InternalDicomStudyId = @Id ORDER BY InstanceNumber, InternalInstanceId`)
  ).recordset;
  return {
    study,
    series: series.map((s) => ({
      ...s,
      id: Number(s.id),
      instances: instances.filter((i) => Number(i.seriesId) === Number(s.id)).map((i) => ({ ...i, id: Number(i.id), seriesId: Number(i.seriesId), fileSize: Number(i.fileSize) })),
    })),
  };
}

/** The stored file's path for one instance, after checking the actor may view its study. */
async function instanceFile(actor, instanceId) {
  const pool = await getPool();
  const r = (
    await pool.request().input('Id', sql.BigInt, instanceId).query(`
      SELECT i.FilePath, s.ImagingFacilityId FROM dbo.DicomInstances i JOIN dbo.DicomStudies s ON s.InternalDicomStudyId = i.InternalDicomStudyId
      WHERE i.InternalInstanceId = @Id`)
  ).recordset[0];
  if (!r || !access.can(actor.access, P.IMAGES_VIEW, r.ImagingFacilityId)) throw notFound();
  const root = path.resolve(config.paths.dicomDir);
  const full = path.resolve(r.FilePath);
  if (!full.startsWith(root + path.sep)) throw notFound();
  return full;
}

/** Links an unmatched study to an order of the same patient and imaging facility. */
async function linkToOrder(actor, id, orderId) {
  const study = await load(actor, id, P.IMAGES_EDIT);
  if (!Number.isInteger(orderId) || orderId < 1) throw new HttpError(400, 'BAD_REQUEST', 'Choose an order.');
  const pool = await getPool();
  const order = (
    await pool.request().input('O', sql.BigInt, orderId).query('SELECT ImagingFacilityId, InternalPatientId, AccessionNumber FROM dbo.Orders WHERE InternalOrderId = @O')
  ).recordset[0];
  if (!order || order.ImagingFacilityId !== study.imagingFacilityId) throw new HttpError(404, 'NOT_FOUND', 'Order not found at this imaging facility.');
  if (Number(order.InternalPatientId) !== study.internalPatientId) throw new HttpError(409, 'CONFLICT', 'The order belongs to a different patient.');
  await pool
    .request()
    .input('Id', sql.BigInt, id)
    .input('O', sql.BigInt, orderId)
    .input('A', sql.NVarChar(16), order.AccessionNumber)
    .input('Actor', sql.Int, actor.id)
    .query(`UPDATE dbo.DicomStudies SET InternalOrderId = @O, AccessionNumber = @A, MatchStatus = 'MATCHED', UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @Actor
            WHERE InternalDicomStudyId = @Id`);
  return load(actor, id, P.IMAGES_VIEW);
}

async function remove(actor, id) {
  await load(actor, id, P.IMAGES_DELETE);
  const pool = await getPool();
  const files = (await pool.request().input('Id', sql.BigInt, id).query('SELECT FilePath FROM dbo.DicomInstances WHERE InternalDicomStudyId = @Id')).recordset;
  const result = (await pool.request().input('InternalDicomStudyId', sql.BigInt, id).input('ActorId', sql.Int, actor.id).execute('dbo.usp_DicomStudies_Delete')).recordset[0].Result;
  if (result === 'NOT_FOUND') throw notFound();
  const root = path.resolve(config.paths.dicomDir);
  for (const f of files) {
    const full = path.resolve(f.FilePath);
    if (full.startsWith(root + path.sep)) await fs.promises.unlink(full).catch((err) => err.code !== 'ENOENT' && logger.error(`Could not remove ${full}`, err));
  }
}

/** Imaging Facilities where the actor may upload (for the upload form) or view images. */
async function imagingFacilitiesFor(actor, code) {
  const ids = scope(actor, code);
  if (ids && !ids.length) return [];
  const pool = await getPool();
  const r = await pool.request().query(`SELECT ImagingFacilityId AS id, ImagingFacilityName AS name FROM dbo.ImagingFacilities WHERE IsActive = 1 ${ids ? `AND ImagingFacilityId IN (${inList(ids)})` : ''} ORDER BY ImagingFacilityName`);
  return r.recordset;
}

module.exports = { ingest, list, get, instanceFile, linkToOrder, remove, imagingFacilitiesFor, readMetadata, dicomDateTime };
