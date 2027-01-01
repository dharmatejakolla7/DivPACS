'use strict';

const { sql, getPool } = require('../db/pool');

const COLUMNS = `n.DicomNodeId, n.LocationId, n.NodeName, n.AeTitle, n.HostName, n.Port, n.ModalityCode, n.Description,
  n.AllowReceive, n.AllowSend, n.IsActive, n.LastVerifiedAt, n.LastVerifyOk, n.LastVerifyMessage`;

const toNode = (r) => ({
  id: r.DicomNodeId,
  locationId: r.LocationId,
  name: r.NodeName,
  aeTitle: r.AeTitle,
  host: r.HostName,
  port: r.Port,
  modality: r.ModalityCode,
  description: r.Description,
  allowReceive: r.AllowReceive,
  allowSend: r.AllowSend,
  isActive: r.IsActive,
  lastVerifiedAt: r.LastVerifiedAt,
  lastVerifyOk: r.LastVerifyOk,
  lastVerifyMessage: r.LastVerifyMessage,
});

const bind = (request, v) =>
  request
    .input('Name', sql.NVarChar(100), v.name)
    .input('AeTitle', sql.VarChar(16), v.aeTitle)
    .input('Host', sql.NVarChar(255), v.host)
    .input('Port', sql.Int, v.port)
    .input('Modality', sql.VarChar(16), v.modality)
    .input('Description', sql.NVarChar(500), v.description)
    .input('AllowReceive', sql.Bit, v.allowReceive)
    .input('AllowSend', sql.Bit, v.allowSend)
    .input('IsActive', sql.Bit, v.isActive);

async function listByLocation(locationId) {
  const pool = await getPool();
  const r = await pool.request().input('LocationId', sql.Int, locationId).query(`
    SELECT ${COLUMNS} FROM dbo.DicomNodes n WHERE n.LocationId = @LocationId ORDER BY n.NodeName;`);
  return r.recordset.map(toNode);
}

async function get(id) {
  const pool = await getPool();
  const r = await pool.request().input('Id', sql.Int, id).query(`SELECT ${COLUMNS} FROM dbo.DicomNodes n WHERE n.DicomNodeId = @Id;`);
  return r.recordset[0] ? toNode(r.recordset[0]) : null;
}

async function create(locationId, v, actorId) {
  const pool = await getPool();
  const request = bind(pool.request().input('LocationId', sql.Int, locationId).input('Actor', sql.Int, actorId), v);
  const r = await request.query(`
    INSERT INTO dbo.DicomNodes (LocationId, NodeName, AeTitle, HostName, Port, ModalityCode, Description, AllowReceive, AllowSend, IsActive, LASTUPDATEUSERID)
    OUTPUT INSERTED.DicomNodeId
    VALUES (@LocationId, @Name, @AeTitle, @Host, @Port, @Modality, @Description, @AllowReceive, @AllowSend, @IsActive, @Actor);`);
  return r.recordset[0].DicomNodeId;
}

async function update(id, v, actorId) {
  const pool = await getPool();
  // A changed address or AE title makes the earlier verification result meaningless.
  const r = await bind(pool.request().input('Id', sql.Int, id).input('Actor', sql.Int, actorId), v).query(`
    UPDATE dbo.DicomNodes SET
      LastVerifiedAt = CASE WHEN AeTitle = @AeTitle AND ISNULL(HostName, N'') = ISNULL(@Host, N'') AND ISNULL(Port, 0) = ISNULL(@Port, 0) THEN LastVerifiedAt END,
      LastVerifyOk = CASE WHEN AeTitle = @AeTitle AND ISNULL(HostName, N'') = ISNULL(@Host, N'') AND ISNULL(Port, 0) = ISNULL(@Port, 0) THEN LastVerifyOk END,
      LastVerifyMessage = CASE WHEN AeTitle = @AeTitle AND ISNULL(HostName, N'') = ISNULL(@Host, N'') AND ISNULL(Port, 0) = ISNULL(@Port, 0) THEN LastVerifyMessage END,
      NodeName = @Name, AeTitle = @AeTitle, HostName = @Host, Port = @Port, ModalityCode = @Modality, Description = @Description,
      AllowReceive = @AllowReceive, AllowSend = @AllowSend, IsActive = @IsActive,
      UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @Actor
    WHERE DicomNodeId = @Id;`);
  return r.rowsAffected[0] > 0;
}

async function remove(id) {
  const pool = await getPool();
  const r = await pool.request().input('Id', sql.Int, id).query('DELETE FROM dbo.DicomNodes WHERE DicomNodeId = @Id;');
  return r.rowsAffected[0] > 0;
}

async function saveVerification(id, ok, message) {
  const pool = await getPool();
  await pool.request().input('Id', sql.Int, id).input('Ok', sql.Bit, ok).input('Message', sql.NVarChar(300), String(message).slice(0, 300)).query(`
    UPDATE dbo.DicomNodes SET LastVerifiedAt = SYSDATETIMEOFFSET(), LastVerifyOk = @Ok, LastVerifyMessage = @Message WHERE DicomNodeId = @Id;`);
}

/** The active station allowed to send to us under this AE title, with the imaging facility of its location. */
async function findSender(aeTitle) {
  const pool = await getPool();
  const r = await pool.request().input('Ae', sql.VarChar(16), aeTitle).query(`
    SELECT n.DicomNodeId, n.NodeName, n.LocationId, l.ImagingFacilityId
    FROM dbo.DicomNodes n
    JOIN dbo.Locations l ON l.LocationId = n.LocationId
    WHERE n.AeTitle = @Ae AND n.AllowReceive = 1 AND n.IsActive = 1 AND l.IsActive = 1 AND l.ImagingFacilityId IS NOT NULL;`);
  const row = r.recordset[0];
  return row ? { nodeId: row.DicomNodeId, name: row.NodeName, locationId: row.LocationId, imagingFacilityId: row.ImagingFacilityId } : null;
}

module.exports = { listByLocation, get, create, update, remove, saveVerification, findSender };
