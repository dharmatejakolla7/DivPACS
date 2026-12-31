-- DivPACS: reference data and the initial administrator (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

-- Default roles (ImagingFacilityId NULL once roles belong to imaging facilities, see 022). Roles.ImagingFacilityId does not exist on a new
-- database until 022 runs, and SQL Server compiles a whole batch first, so the filter on it is dynamic SQL.
DECLARE @DefaultsOnly NVARCHAR(100) =
    CASE WHEN COL_LENGTH(N'dbo.Roles', N'ImagingFacilityId') IS NULL THEN N'' ELSE N' AND target.ImagingFacilityId IS NULL' END;
DECLARE @Merge NVARCHAR(MAX) = N'
MERGE dbo.Roles AS target
USING (VALUES
    (N''ADMIN'',      N''System Administrator'', N''Full access to DivPACS configuration and users''),
    (N''RADIOLOGIST'',   N''Radiologist'',          N''Reads studies and reports on orders''),
    (N''TECHNOLOGIST'',  N''Imaging Technologist'', N''Performs exams, uploads and checks images''),
    (N''RECEPTION'',     N''Front Desk'',           N''Patient registration and exam orders''),
    (N''REFERRING'',     N''Referring Physician'',  N''Orders exams and views images and reports''),
    (N''PACS_ADMIN'',    N''PACS Administrator'',   N''Manages stored images, uploads and matching''),
    (N''MANAGER'',       N''Radiology Manager'',    N''Oversees facility operations and reporting'')
) AS source (RoleCode, RoleName, Description)
ON target.RoleCode = source.RoleCode' + @DefaultsOnly + N'
WHEN NOT MATCHED THEN
    INSERT (RoleCode, RoleName, Description) VALUES (source.RoleCode, source.RoleName, source.Description);';
EXEC sys.sp_executesql @Merge;
GO

DECLARE @AdminRoleId INT;
DECLARE @Lookup NVARCHAR(400) = N'SELECT @Id = RoleId FROM dbo.Roles WHERE RoleCode = N''ADMIN'''
    + CASE WHEN COL_LENGTH(N'dbo.Roles', N'ImagingFacilityId') IS NULL THEN N'' ELSE N' AND ImagingFacilityId IS NULL' END;
EXEC sys.sp_executesql @Lookup, N'@Id INT OUTPUT', @Id = @AdminRoleId OUTPUT;

IF NOT EXISTS (SELECT 1 FROM dbo.Users WHERE Username = N'DIVPACSADMIN')
BEGIN
    INSERT INTO dbo.Users (Username, PasswordHash, DisplayName, RoleId, MustChangePassword)
    VALUES (N'DIVPACSADMIN', N'$(ADMIN_HASH)', N'DivPACS Administrator', @AdminRoleId, 1);
    PRINT 'Created initial user DIVPACSADMIN';
END
ELSE IF N'$(RESET_ADMIN)' = N'1'
BEGIN
    UPDATE dbo.Users
    SET PasswordHash = N'$(ADMIN_HASH)', IsActive = 1, FailedLoginCount = 0, LockoutUntil = NULL,
        MustChangePassword = 1, UpdatedAt = SYSUTCDATETIME()
    WHERE Username = N'DIVPACSADMIN';
    PRINT 'Reset DIVPACSADMIN password to the default';
END
ELSE
    PRINT 'User DIVPACSADMIN already exists (use "npm run setup -- --reset-admin" to reset its password).';
GO
