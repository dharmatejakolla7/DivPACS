'use strict';

const { sql, getPool } = require('../db/pool');

async function listPrivileges() {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT PrivilegeCode, PrivilegeName, Category, Description
    FROM dbo.Privileges
    ORDER BY SortOrder, PrivilegeCode;`);
  return result.recordset.map((p) => ({ code: p.PrivilegeCode, name: p.PrivilegeName, category: p.Category, description: p.Description }));
}

/**
 * A user's access, scoped by imaging facility:
 *   { systemAdmin, byImagingFacility: { [imagingFacilityId]: [privilege codes] } }
 * A role gives its privileges only at the imaging facility where the user holds it; extra privileges are per imaging facility
 * too. A system administrator holds every privilege at every imaging facility. The main role (Users.RoleId) gives none.
 */
async function getAccess(userId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT IsSystemAdmin FROM dbo.Users WHERE UserId = @UserId;

      SELECT uh.ImagingFacilityId, rp.PrivilegeCode
      FROM dbo.UserImagingFacilities uh JOIN dbo.RolePrivileges rp ON rp.RoleId = uh.RoleId
      WHERE uh.UserId = @UserId
      UNION
      SELECT up.ImagingFacilityId, up.PrivilegeCode FROM dbo.UserPrivileges up WHERE up.UserId = @UserId;

      SELECT ImagingFacilityId FROM dbo.ImagingFacilities;
      SELECT PrivilegeCode FROM dbo.Privileges;`);
  const [userRows, grantRows, imagingFacilityRows, privilegeRows] = result.recordsets;
  const systemAdmin = Boolean(userRows[0]?.IsSystemAdmin);
  const byImagingFacility = {};
  if (systemAdmin) {
    const all = privilegeRows.map((p) => p.PrivilegeCode).sort();
    for (const h of imagingFacilityRows) byImagingFacility[h.ImagingFacilityId] = all;
  } else {
    for (const r of grantRows) (byImagingFacility[r.ImagingFacilityId] ||= []).push(r.PrivilegeCode);
    for (const id of Object.keys(byImagingFacility)) byImagingFacility[id].sort();
  }
  return { systemAdmin, byImagingFacility };
}

/**
 * For the Edit Privileges screen: per imaging facility the user belongs to, every privilege they hold there and where it
 * comes from. sources: { [imagingFacilityId]: { [code]: [{ type: 'role', roleId, roleCode, roleName } | { type: 'user', grantedBy, grantedAt }] } }
 */
async function getUserPrivilegeSources(userId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      SELECT uh.ImagingFacilityId, rp.PrivilegeCode, 'role' AS SourceType, r.RoleId, r.RoleCode, r.RoleName,
             CAST(NULL AS NVARCHAR(100)) AS GrantedBy, CAST(NULL AS DATETIME2(3)) AS GrantedAt
      FROM dbo.UserImagingFacilities uh
      JOIN dbo.Roles r ON r.RoleId = uh.RoleId
      JOIN dbo.RolePrivileges rp ON rp.RoleId = uh.RoleId
      WHERE uh.UserId = @UserId
      UNION ALL
      SELECT up.ImagingFacilityId, up.PrivilegeCode, 'user', NULL, NULL, NULL, g.DisplayName, up.GrantedAt
      FROM dbo.UserPrivileges up
      LEFT JOIN dbo.Users g ON g.UserId = up.GrantedBy
      WHERE up.UserId = @UserId;`);
  const out = {};
  for (const r of result.recordset) {
    const list = ((out[r.ImagingFacilityId] ||= {})[r.PrivilegeCode] ||= []);
    list.push(
      r.SourceType === 'user'
        ? { type: 'user', grantedBy: r.GrantedBy, grantedAt: r.GrantedAt }
        : { type: 'role', roleId: r.RoleId, roleCode: r.RoleCode, roleName: r.RoleName }
    );
  }
  return out;
}

async function getRolePrivileges(roleId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .query('SELECT PrivilegeCode FROM dbo.RolePrivileges WHERE RoleId = @RoleId ORDER BY PrivilegeCode;');
  return result.recordset.map((r) => r.PrivilegeCode);
}

/** Replaces a role's privileges with exactly `codes`, keeping GrantedAt/By on unchanged rows. */
async function setRolePrivileges(roleId, codes, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('RoleId', sql.Int, roleId)
    .input('Codes', sql.NVarChar(sql.MAX), JSON.stringify(codes))
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      DECLARE @Wanted TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
      INSERT INTO @Wanted SELECT DISTINCT p.PrivilegeCode
      FROM OPENJSON(@Codes) WITH (code VARCHAR(40) '$') AS j JOIN dbo.Privileges p ON p.PrivilegeCode = j.code;
      DELETE t FROM dbo.RolePrivileges t
      WHERE t.RoleId = @RoleId AND NOT EXISTS (SELECT 1 FROM @Wanted w WHERE w.PrivilegeCode = t.PrivilegeCode);
      INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode, GrantedBy)
      SELECT @RoleId, w.PrivilegeCode, @ActorId FROM @Wanted w
      WHERE NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges t WHERE t.RoleId = @RoleId AND t.PrivilegeCode = w.PrivilegeCode);
      COMMIT;`);
}

/** Replaces a user's extra privileges at one imaging facility with exactly `codes`. */
async function setUserPrivileges(userId, imagingFacilityId, codes, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('ImagingFacilityId', sql.Int, imagingFacilityId)
    .input('Codes', sql.NVarChar(sql.MAX), JSON.stringify(codes))
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      DECLARE @Wanted TABLE (PrivilegeCode VARCHAR(40) PRIMARY KEY);
      INSERT INTO @Wanted SELECT DISTINCT p.PrivilegeCode
      FROM OPENJSON(@Codes) WITH (code VARCHAR(40) '$') AS j JOIN dbo.Privileges p ON p.PrivilegeCode = j.code;
      DELETE t FROM dbo.UserPrivileges t
      WHERE t.UserId = @UserId AND t.ImagingFacilityId = @ImagingFacilityId
        AND NOT EXISTS (SELECT 1 FROM @Wanted w WHERE w.PrivilegeCode = t.PrivilegeCode);
      INSERT INTO dbo.UserPrivileges (UserId, ImagingFacilityId, PrivilegeCode, GrantedBy)
      SELECT @UserId, @ImagingFacilityId, w.PrivilegeCode, @ActorId FROM @Wanted w
      WHERE NOT EXISTS (SELECT 1 FROM dbo.UserPrivileges t
                        WHERE t.UserId = @UserId AND t.ImagingFacilityId = @ImagingFacilityId AND t.PrivilegeCode = w.PrivilegeCode);
      COMMIT;`);
}

/** Removes extra privileges a user holds at imaging facilities they no longer belong to. */
async function pruneUserPrivileges(userId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .query(`
      DELETE up FROM dbo.UserPrivileges up
      WHERE up.UserId = @UserId
        AND NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = up.UserId AND uh.ImagingFacilityId = up.ImagingFacilityId);`);
}

/**
 * Turns system administrator on or off. On: the user joins every imaging facility they are not in as System
 * Administrator. Off: every System Administrator membership is removed (keeping at least one imaging facility, which
 * becomes the main role), so no administrator access is left behind at any imaging facility.
 */
async function setSystemAdmin(userId, value, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('UserId', sql.Int, userId)
    .input('Value', sql.Bit, value)
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      UPDATE dbo.Users SET IsSystemAdmin = @Value, UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @ActorId WHERE UserId = @UserId;
      -- Each imaging facility's own System Administrator role.
      DECLARE @AdminRoles TABLE (ImagingFacilityId INT PRIMARY KEY, RoleId INT);
      INSERT INTO @AdminRoles SELECT ImagingFacilityId, RoleId FROM dbo.Roles WHERE RoleCode = N'ADMIN' AND ImagingFacilityId IS NOT NULL;

      IF @Value = 1
          INSERT INTO dbo.UserImagingFacilities (UserId, ImagingFacilityId, RoleId)
          SELECT @UserId, a.ImagingFacilityId, a.RoleId
          FROM @AdminRoles a
          WHERE NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = @UserId AND uh.ImagingFacilityId = a.ImagingFacilityId);
      ELSE
      BEGIN
          DECLARE @MainCode NVARCHAR(30) = (SELECT r.RoleCode FROM dbo.Users u JOIN dbo.Roles r ON r.RoleId = u.RoleId WHERE u.UserId = @UserId);
          IF @MainCode = N'ADMIN' SET @MainCode = NULL;
          DECLARE @IsAdminRow TABLE (ImagingFacilityId INT PRIMARY KEY);
          INSERT INTO @IsAdminRow SELECT uh.ImagingFacilityId FROM dbo.UserImagingFacilities uh JOIN @AdminRoles a ON a.RoleId = uh.RoleId WHERE uh.UserId = @UserId;
          -- Imaging facilities where the user is System Administrator: removed, except one kept with the main role (that
          -- imaging facility's copy of it) when they would otherwise belong to no imaging facility.
          IF NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = @UserId AND uh.ImagingFacilityId NOT IN (SELECT ImagingFacilityId FROM @IsAdminRow))
             AND @MainCode IS NOT NULL
              UPDATE TOP (1) uh SET RoleId = r.RoleId
              FROM dbo.UserImagingFacilities uh
              JOIN dbo.Roles r ON r.ImagingFacilityId = uh.ImagingFacilityId AND r.RoleCode = @MainCode
              WHERE uh.UserId = @UserId AND uh.ImagingFacilityId IN (SELECT ImagingFacilityId FROM @IsAdminRow);
          DELETE FROM @IsAdminRow;
          INSERT INTO @IsAdminRow SELECT uh.ImagingFacilityId FROM dbo.UserImagingFacilities uh JOIN @AdminRoles a ON a.RoleId = uh.RoleId WHERE uh.UserId = @UserId;
          IF EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = @UserId AND uh.ImagingFacilityId NOT IN (SELECT ImagingFacilityId FROM @IsAdminRow))
              DELETE FROM dbo.UserImagingFacilities WHERE UserId = @UserId AND ImagingFacilityId IN (SELECT ImagingFacilityId FROM @IsAdminRow);
          DELETE up FROM dbo.UserPrivileges up
          WHERE up.UserId = @UserId
            AND NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = up.UserId AND uh.ImagingFacilityId = up.ImagingFacilityId);
      END
      COMMIT;`);
}

async function countActiveSystemAdmins(excludeUserId) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('ExcludeUserId', sql.Int, excludeUserId)
    .query('SELECT COUNT(*) AS Total FROM dbo.Users WHERE IsSystemAdmin = 1 AND IsActive = 1 AND UserId <> @ExcludeUserId;');
  return result.recordset[0].Total;
}

module.exports = {
  listPrivileges,
  getAccess,
  getUserPrivilegeSources,
  getRolePrivileges,
  setRolePrivileges,
  setUserPrivileges,
  pruneUserPrivileges,
  setSystemAdmin,
  countActiveSystemAdmins,
};
