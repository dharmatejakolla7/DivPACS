'use strict';

const { sql, getPool } = require('../db/pool');

const TYPES = ['TRANSMIT', 'RECEIVE', 'REQUEST', 'ERROR'];

const trim = (v, n) => (v == null || v === '' ? null : String(v).slice(0, n));

function bind(request, e) {
  return request
    .input('Type', sql.VarChar(10), e.type)
    .input('Direction', sql.VarChar(3), e.direction)
    .input('Operation', sql.VarChar(20), e.operation)
    .input('PatientId', sql.NVarChar(64), trim(e.patientId, 64))
    .input('PatientName', sql.NVarChar(200), trim(e.patientName, 200))
    .input('Accession', sql.NVarChar(64), trim(e.accession, 64))
    .input('StudyUid', sql.VarChar(64), trim(e.studyUid, 64))
    .input('RemoteAe', sql.VarChar(16), trim(e.remoteAe, 16))
    .input('RemoteAddress', sql.NVarChar(100), trim(e.remoteAddress, 100))
    .input('LocalAe', sql.VarChar(16), trim(e.localAe, 16))
    .input('FacilityId', sql.Int, e.imagingFacilityId ?? null)
    .input('ObjectCount', sql.Int, e.objectCount ?? 0)
    .input('TotalBytes', sql.BigInt, e.totalBytes ?? 0)
    .input('DurationMs', sql.Int, e.durationMs ?? null)
    .input('Succeeded', sql.Bit, e.succeeded !== false)
    .input('Message', sql.NVarChar(1000), trim(e.message, 1000));
}

/** Adds one entry and returns its id. */
async function add(entry) {
  const pool = await getPool();
  const r = await bind(pool.request(), entry).query(`
    INSERT INTO dbo.DicomCommunicationLog (LogType, Direction, Operation, PatientId, PatientName, AccessionNumber, StudyInstanceUID, RemoteAeTitle, RemoteAddress,
                                           LocalAeTitle, ImagingFacilityId, ObjectCount, TotalBytes, DurationMs, Succeeded, Message)
    VALUES (@Type, @Direction, @Operation, @PatientId, @PatientName, @Accession, @StudyUid, @RemoteAe, @RemoteAddress, @LocalAe, @FacilityId, @ObjectCount,
            @TotalBytes, @DurationMs, @Succeeded, @Message);
    SELECT CAST(SCOPE_IDENTITY() AS BIGINT) AS LogId`);
  return Number(r.recordset[0].LogId);
}

/** Updates the running totals of a receive entry while its study is still arriving. */
async function updateProgress(id, { objectCount, totalBytes, durationMs, message }) {
  const pool = await getPool();
  await pool
    .request()
    .input('Id', sql.BigInt, id)
    .input('ObjectCount', sql.Int, objectCount)
    .input('TotalBytes', sql.BigInt, totalBytes)
    .input('DurationMs', sql.Int, durationMs)
    .input('Message', sql.NVarChar(1000), trim(message, 1000))
    .query(`UPDATE dbo.DicomCommunicationLog SET ObjectCount = @ObjectCount, TotalBytes = @TotalBytes, DurationMs = @DurationMs, Message = @Message WHERE LogId = @Id`);
}

const toEntry = (r) => ({
  id: Number(r.LogId),
  type: r.LogType,
  direction: r.Direction,
  operation: r.Operation,
  occurredAt: r.OccurredAt,
  patientId: r.PatientId,
  patientName: r.PatientName,
  accession: r.AccessionNumber,
  studyUid: r.StudyInstanceUID,
  remoteAe: r.RemoteAeTitle,
  remoteAddress: r.RemoteAddress,
  localAe: r.LocalAeTitle,
  imagingFacilityId: r.ImagingFacilityId,
  objectCount: r.ObjectCount,
  totalBytes: Number(r.TotalBytes),
  durationMs: r.DurationMs,
  succeeded: r.Succeeded,
  message: r.Message,
});

/** Entries of one type, newest first; `q` matches patient id or name, accession, AE title or the message. */
async function list(type, { q, limit, offset }) {
  const pool = await getPool();
  const req = pool.request().input('Type', sql.VarChar(10), type);
  let where = 'LogType = @Type';
  if (q) {
    req.input('Q', sql.NVarChar(102), `%${q.replace(/[%_[]/g, '[$&]')}%`);
    where += ' AND (PatientId LIKE @Q OR PatientName LIKE @Q OR AccessionNumber LIKE @Q OR RemoteAeTitle LIKE @Q OR Message LIKE @Q)';
  }
  const total = (await req.query(`SELECT COUNT(*) AS n FROM dbo.DicomCommunicationLog WHERE ${where}`)).recordset[0].n;
  const rows = (await req.query(`SELECT * FROM dbo.DicomCommunicationLog WHERE ${where} ORDER BY OccurredAt DESC, LogId DESC OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`)).recordset;
  return { entries: rows.map(toEntry), total };
}

module.exports = { TYPES, add, updateProgress, list };
