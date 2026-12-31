-- DivPACS: "Can edit privileges", separate from "Can edit users"; DIVPACSADMIN changed only by itself (idempotent).
--   * PRIVILEGES_EDIT at imaging facility H: give or remove a user's extra privileges at H, and change which privileges
--     H's own roles carry. USERS_EDIT keeps the person's details, imaging facilities and role assignment.
--   * On first run only the System Administrator roles get it (they hold every privilege anyway); grant it to
--     other roles or users as needed.
--   * DIVPACSADMIN is always active and a system administrator (so it holds every privilege at every imaging facility), and
--     its account can be changed only by DIVPACSADMIN itself. The app enforces this; the trigger below also stops a
--     direct write to its row that names another user as the actor. Setup scripts and a DBA (no app actor) are allowed.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'PRIVILEGES_EDIT')
BEGIN
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('PRIVILEGES_EDIT', N'Can edit privileges', N'Users',
            N'Give or remove a user''s privileges, and change which privileges an imaging facility''s roles have.', 55);

    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT r.RoleId, 'PRIVILEGES_EDIT' FROM dbo.Roles r
    WHERE r.RoleCode = N'ADMIN'
      AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'PRIVILEGES_EDIT');
    PRINT 'Added privilege PRIVILEGES_EDIT (System Administrator roles only)';
END
GO

UPDATE dbo.Privileges
SET Description = N'Add users and change their details, imaging facilities and roles. Changing privileges needs "Can edit privileges".'
WHERE PrivilegeCode = 'USERS_EDIT' AND Description <> N'Add users and change their details, imaging facilities and roles. Changing privileges needs "Can edit privileges".';
GO

/* ---------- DIVPACSADMIN ---------- */

-- Restores what the account must always have (e.g. after a database restore).
UPDATE dbo.Users SET IsSystemAdmin = 1, IsActive = 1 WHERE Username = N'DIVPACSADMIN' AND (IsSystemAdmin = 0 OR IsActive = 0);
GO

/*
  An app session acts as a user only when it sets SESSION_CONTEXT(N'DivPACSUserId') or LASTUPDATEUSERID. Writes by
  setup scripts or a DBA set neither and are allowed. Sign-in bookkeeping (last login, failed count, lockout) is
  allowed, so that DIVPACSADMIN can still sign in and be locked out after wrong passwords.
*/
CREATE OR ALTER TRIGGER dbo.TR_Users_ProtectBuiltInAdmin
ON dbo.Users
AFTER UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    IF NOT EXISTS (SELECT 1 FROM deleted WHERE Username = N'DIVPACSADMIN') RETURN;

    DECLARE @AdminId INT = (SELECT UserId FROM deleted WHERE Username = N'DIVPACSADMIN');
    DECLARE @Actor INT = TRY_CAST(SESSION_CONTEXT(N'DivPACSUserId') AS INT);
    IF @Actor IS NULL AND EXISTS (SELECT 1 FROM inserted) AND UPDATE(LASTUPDATEUSERID)
        SET @Actor = (SELECT LASTUPDATEUSERID FROM inserted WHERE UserId = @AdminId);

    IF NOT EXISTS (SELECT 1 FROM inserted)
    BEGIN
        ROLLBACK;
        THROW 51000, 'DIVPACSADMIN is the built-in administrator account and cannot be deleted.', 1;
    END

    IF EXISTS (SELECT 1 FROM inserted WHERE UserId = @AdminId AND (IsSystemAdmin = 0 OR IsActive = 0 OR Username <> N'DIVPACSADMIN'))
    BEGIN
        ROLLBACK;
        THROW 51000, 'DIVPACSADMIN must stay active and a system administrator.', 1;
    END

    IF @Actor IS NOT NULL AND @Actor <> @AdminId
       AND EXISTS
       (
           SELECT 1
           FROM sys.columns c
           WHERE c.object_id = OBJECT_ID(N'dbo.Users')
             AND c.name NOT IN (N'LastLoginAt', N'PreviousLoginAt', N'FailedLoginCount', N'LockoutUntil',
                                N'UpdatedAt', N'LASTUPDATEUSER')
             AND c.is_computed = 0
             AND TYPE_NAME(c.system_type_id) <> N'timestamp'
             AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                 & POWER(2, (c.column_id - 1) % 8) <> 0
       )
    BEGIN
        ROLLBACK;
        THROW 51000, 'Only DIVPACSADMIN can change the DIVPACSADMIN account.', 1;
    END
END
GO

PRINT 'Can edit privileges is in place; DIVPACSADMIN is protected';
GO
