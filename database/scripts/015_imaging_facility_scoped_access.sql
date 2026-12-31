-- DivPACS: imaging-facility-scoped access control (idempotent).
--   * Users.IsSystemAdmin: every privilege in every imaging facility. DIVPACSADMIN is one by default.
--   * A role gives its privileges only at the imaging facility where the user holds it (dbo.UserImagingFacilities).
--   * Extra privileges are granted per imaging facility (dbo.UserPrivileges.ImagingFacilityId).
--   * Users.RoleId (the "main role") is a label for grouping and gives no privileges.
--   * Every new imaging facility automatically gets each system administrator as a member.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Users', N'IsSystemAdmin') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD IsSystemAdmin BIT NOT NULL CONSTRAINT DF_Users_IsSystemAdmin DEFAULT 0;
    PRINT 'Added column dbo.Users.IsSystemAdmin';
END
GO

UPDATE dbo.Users SET IsSystemAdmin = 1 WHERE Username = N'DIVPACSADMIN' AND IsSystemAdmin = 0;
GO

/* ---------- Extra privileges become per imaging facility ---------- */

IF COL_LENGTH(N'dbo.UserPrivileges', N'ImagingFacilityId') IS NULL
BEGIN
    ALTER TABLE dbo.UserPrivileges ADD ImagingFacilityId INT NULL;
    PRINT 'Added column dbo.UserPrivileges.ImagingFacilityId';
END
GO

IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.UserPrivileges') AND name = N'ImagingFacilityId' AND is_nullable = 1)
BEGIN
    SET XACT_ABORT ON;
    BEGIN TRAN;

    -- Existing extras (granted before this change) are kept at every imaging facility the user belongs to.
    -- The old key (UserId, PrivilegeCode) allows one row per privilege, so copy them aside first.
    SELECT UserId, PrivilegeCode, GrantedAt, GrantedBy INTO #OldExtras FROM dbo.UserPrivileges WHERE ImagingFacilityId IS NULL;
    DELETE FROM dbo.UserPrivileges WHERE ImagingFacilityId IS NULL;

    ALTER TABLE dbo.UserPrivileges DROP CONSTRAINT PK_UserPrivileges;
    ALTER TABLE dbo.UserPrivileges ALTER COLUMN ImagingFacilityId INT NOT NULL;
    ALTER TABLE dbo.UserPrivileges ADD CONSTRAINT PK_UserPrivileges PRIMARY KEY (UserId, ImagingFacilityId, PrivilegeCode);

    INSERT INTO dbo.UserPrivileges (UserId, PrivilegeCode, GrantedAt, GrantedBy, ImagingFacilityId)
    SELECT o.UserId, o.PrivilegeCode, o.GrantedAt, o.GrantedBy, uh.ImagingFacilityId
    FROM #OldExtras o
    JOIN dbo.UserImagingFacilities uh ON uh.UserId = o.UserId;

    COMMIT;
    PRINT 'dbo.UserPrivileges is now per imaging facility';
END
GO

IF OBJECT_ID(N'dbo.FK_UserPrivileges_ImagingFacilities', N'F') IS NULL
    ALTER TABLE dbo.UserPrivileges ADD CONSTRAINT FK_UserPrivileges_ImagingFacilities FOREIGN KEY (ImagingFacilityId) REFERENCES dbo.ImagingFacilities (ImagingFacilityId);
GO

/* ---------- System administrators belong to every imaging facility ---------- */

INSERT INTO dbo.UserImagingFacilities (UserId, ImagingFacilityId, RoleId)
SELECT u.UserId, h.ImagingFacilityId, r.RoleId
FROM dbo.Users u
CROSS JOIN dbo.ImagingFacilities h
-- Only while there is one shared ADMIN role. Once imaging facilities have their own roles (022), new imaging facilities add
-- system administrators themselves, so this one-time step is skipped.
JOIN dbo.Roles r ON r.RoleCode = N'ADMIN'
    AND (COL_LENGTH(N'dbo.Roles', N'ImagingFacilityId') IS NULL OR (SELECT COUNT(*) FROM dbo.Roles x WHERE x.RoleCode = N'ADMIN') = 1)
WHERE u.IsSystemAdmin = 1
  AND NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = u.UserId AND uh.ImagingFacilityId = h.ImagingFacilityId);
GO

-- Replaced by the per-imaging-facility version in 022_imaging_facility_roles_and_list_privileges.sql; created here only once.
IF OBJECT_ID(N'dbo.TR_ImagingFacilities_AddSystemAdmins', N'TR') IS NULL
    EXEC(N'CREATE TRIGGER dbo.TR_ImagingFacilities_AddSystemAdmins
ON dbo.ImagingFacilities
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    INSERT INTO dbo.UserImagingFacilities (UserId, ImagingFacilityId, RoleId)
    SELECT u.UserId, i.ImagingFacilityId, r.RoleId
    FROM inserted i
    CROSS JOIN dbo.Users u
    JOIN dbo.Roles r ON r.RoleCode = N''ADMIN''
    WHERE u.IsSystemAdmin = 1
      AND NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = u.UserId AND uh.ImagingFacilityId = i.ImagingFacilityId);
END');
GO

PRINT 'ImagingFacility-scoped access is in place';
GO
