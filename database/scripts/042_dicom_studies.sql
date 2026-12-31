-- DivPACS: DICOM images - studies, series and instances received for an order, with trigger-driven events (idempotent).
--   * A DICOM study belongs to one imaging facility and, once matched on AccessionNumber, to one order (InternalOrderId).
--     An image that matches no order is stored as UNMATCHED and linked later.
--   * Image files stay on disk (DICOM_DIR); the database keeps the metadata and each file's path.
--   * Events: every DICOM study inserted, matched to an order or deleted writes IMG / STORED to EVENT_QUEUE with
--     INTERNALDICOMSTUDYID, INTERNALSTUDYID (= the order, when matched) and INTERNALPATIENTID.
--     Image counters changing as instances arrive write nothing.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.EVENT_QUEUE', N'INTERNALDICOMSTUDYID') IS NULL
BEGIN
    ALTER TABLE dbo.EVENT_QUEUE ADD INTERNALDICOMSTUDYID BIGINT NULL;
    PRINT 'Added column dbo.EVENT_QUEUE.INTERNALDICOMSTUDYID';
END
GO

IF OBJECT_ID(N'dbo.DicomStudies', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DicomStudies
    (
        InternalDicomStudyId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DicomStudies PRIMARY KEY,
        ImagingFacilityId           INT            NOT NULL CONSTRAINT FK_DicomStudies_ImagingFacilities REFERENCES dbo.ImagingFacilities (ImagingFacilityId),
        InternalPatientId    BIGINT         NOT NULL CONSTRAINT FK_DicomStudies_Patients REFERENCES dbo.Patients (InternalPatientId),
        InternalOrderId      BIGINT         NULL     CONSTRAINT FK_DicomStudies_Orders REFERENCES dbo.Orders (InternalOrderId) ON DELETE SET NULL,
        -- DICOM Study Instance UID (0020,000D): the study's identity everywhere.
        StudyInstanceUID     VARCHAR(64)    NOT NULL,
        AccessionNumber      NVARCHAR(16)   NULL,
        StudyDateTime        DATETIME2(0)   NULL,
        StudyDescription     NVARCHAR(300)  NULL,
        ReferringPhysician   NVARCHAR(200)  NULL,
        -- What the images carried, kept as received even when the patient was matched to a different record.
        DicomPatientName     NVARCHAR(200)  NULL,
        DicomPatientId       NVARCHAR(64)   NULL,
        Modalities           VARCHAR(64)    NULL,
        NumberOfSeries       INT            NOT NULL CONSTRAINT DF_DicomStudies_Series DEFAULT 0,
        NumberOfInstances    INT            NOT NULL CONSTRAINT DF_DicomStudies_Instances DEFAULT 0,
        TotalBytes           BIGINT         NOT NULL CONSTRAINT DF_DicomStudies_Bytes DEFAULT 0,
        MatchStatus          VARCHAR(10)    NOT NULL CONSTRAINT DF_DicomStudies_Match DEFAULT 'UNMATCHED'
                             CONSTRAINT CK_DicomStudies_Match CHECK (MatchStatus IN ('MATCHED', 'UNMATCHED')),
        ReceivedAt           DATETIMEOFFSET(3) NOT NULL CONSTRAINT DF_DicomStudies_ReceivedAt DEFAULT SYSDATETIMEOFFSET(),
        CreatedBy            INT            NULL,
        UpdatedAt            DATETIMEOFFSET(3) NOT NULL CONSTRAINT DF_DicomStudies_UpdatedAt DEFAULT SYSDATETIMEOFFSET(),
        LASTUPDATEUSERID     INT            NULL,
        RowVer               ROWVERSION     NOT NULL
    );
    CREATE UNIQUE INDEX UX_DicomStudies_Uid ON dbo.DicomStudies (StudyInstanceUID);
    CREATE INDEX IX_DicomStudies_ImagingFacility_Received ON dbo.DicomStudies (ImagingFacilityId, ReceivedAt DESC);
    CREATE INDEX IX_DicomStudies_Order ON dbo.DicomStudies (InternalOrderId) WHERE InternalOrderId IS NOT NULL;
    CREATE INDEX IX_DicomStudies_Patient ON dbo.DicomStudies (InternalPatientId);
    PRINT 'Created table dbo.DicomStudies';
END
GO

IF OBJECT_ID(N'dbo.DicomSeries', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DicomSeries
    (
        InternalSeriesId     BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DicomSeries PRIMARY KEY,
        InternalDicomStudyId BIGINT         NOT NULL CONSTRAINT FK_DicomSeries_Studies REFERENCES dbo.DicomStudies (InternalDicomStudyId) ON DELETE CASCADE,
        SeriesInstanceUID    VARCHAR(64)    NOT NULL,
        SeriesNumber         INT            NULL,
        Modality             VARCHAR(16)    NULL,
        SeriesDescription    NVARCHAR(200)  NULL,
        BodyPartExamined     NVARCHAR(64)   NULL,
        NumberOfInstances    INT            NOT NULL CONSTRAINT DF_DicomSeries_Instances DEFAULT 0,
        CreatedAt            DATETIMEOFFSET(3) NOT NULL CONSTRAINT DF_DicomSeries_CreatedAt DEFAULT SYSDATETIMEOFFSET()
    );
    CREATE UNIQUE INDEX UX_DicomSeries_Uid ON dbo.DicomSeries (SeriesInstanceUID);
    CREATE INDEX IX_DicomSeries_Study ON dbo.DicomSeries (InternalDicomStudyId, SeriesNumber);
    PRINT 'Created table dbo.DicomSeries';
END
GO

IF OBJECT_ID(N'dbo.DicomInstances', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DicomInstances
    (
        InternalInstanceId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DicomInstances PRIMARY KEY,
        InternalSeriesId     BIGINT         NOT NULL CONSTRAINT FK_DicomInstances_Series REFERENCES dbo.DicomSeries (InternalSeriesId) ON DELETE CASCADE,
        -- Kept beside the series id so a study's files are one query; the study delete removes them through the series.
        InternalDicomStudyId BIGINT         NOT NULL,
        SOPInstanceUID       VARCHAR(64)    NOT NULL,
        SOPClassUID          VARCHAR(64)    NULL,
        InstanceNumber       INT            NULL,
        ImageRows            INT            NULL,
        ImageColumns         INT            NULL,
        NumberOfFrames       INT            NULL,
        TransferSyntaxUID    VARCHAR(64)    NULL,
        FilePath             NVARCHAR(500) NOT NULL,
        FileSize             BIGINT         NOT NULL,
        ReceivedAt           DATETIMEOFFSET(3) NOT NULL CONSTRAINT DF_DicomInstances_ReceivedAt DEFAULT SYSDATETIMEOFFSET()
    );
    CREATE UNIQUE INDEX UX_DicomInstances_Uid ON dbo.DicomInstances (SOPInstanceUID);
    CREATE INDEX IX_DicomInstances_Series ON dbo.DicomInstances (InternalSeriesId, InstanceNumber);
    CREATE INDEX IX_DicomInstances_Study ON dbo.DicomInstances (InternalDicomStudyId);
    PRINT 'Created table dbo.DicomInstances';
END
GO

/* ---------- Events ---------- */

CREATE OR ALTER TRIGGER dbo.TR_DicomStudies_EventQueue
ON dbo.DicomStudies
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'DivPACSUserId') AS INT);

    IF @HasInserted = 1 AND @HasDeleted = 0
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALDICOMSTUDYID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'IMG', 'STORED', i.InternalPatientId, i.InternalOrderId, i.InternalDicomStudyId,
               COALESCE(i.LASTUPDATEUSERID, i.CreatedBy, @SessionUserId),
               (SELECT Username FROM dbo.Users WHERE UserId = COALESCE(i.LASTUPDATEUSERID, i.CreatedBy, @SessionUserId)), 'INSERTED'
        FROM inserted i
        ORDER BY i.InternalDicomStudyId;
        RETURN;
    END

    IF @HasInserted = 1 AND @HasDeleted = 1
    BEGIN
        -- Only a change of order or patient is an event; counters and totals move with every received image.
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALDICOMSTUDYID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'IMG', 'STORED', i.InternalPatientId, i.InternalOrderId, i.InternalDicomStudyId,
               COALESCE(i.LASTUPDATEUSERID, @SessionUserId),
               (SELECT Username FROM dbo.Users WHERE UserId = COALESCE(i.LASTUPDATEUSERID, @SessionUserId)), 'UPDATED'
        FROM inserted i
        JOIN deleted d ON d.InternalDicomStudyId = i.InternalDicomStudyId
        WHERE ISNULL(i.InternalOrderId, 0) <> ISNULL(d.InternalOrderId, 0) OR i.InternalPatientId <> d.InternalPatientId
        ORDER BY i.InternalDicomStudyId;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALDICOMSTUDYID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'IMG', 'STORED', d.InternalPatientId, d.InternalOrderId, d.InternalDicomStudyId, @SessionUserId,
           (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
    FROM deleted d
    ORDER BY d.InternalDicomStudyId;
END
GO

/*
  Deletes a DICOM study and its series/instance rows, recording the actor for its IMG^STORED DELETED event.
  The caller removes the files afterwards, using the paths it read first.
  Result: OK | NOT_FOUND.
*/
CREATE OR ALTER PROCEDURE dbo.usp_DicomStudies_Delete
    @InternalDicomStudyId BIGINT,
    @ActorId              INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK';

    BEGIN TRY
        BEGIN TRAN;
        IF NOT EXISTS (SELECT 1 FROM dbo.DicomStudies WITH (UPDLOCK, HOLDLOCK) WHERE InternalDicomStudyId = @InternalDicomStudyId)
        BEGIN
            SET @Result = 'NOT_FOUND';
            ROLLBACK;
        END
        ELSE
        BEGIN
            EXEC sys.sp_set_session_context @key = N'DivPACSUserId', @value = @ActorId;
            DELETE FROM dbo.DicomStudies WHERE InternalDicomStudyId = @InternalDicomStudyId;
            EXEC sys.sp_set_session_context @key = N'DivPACSUserId', @value = NULL;
            COMMIT;
        END
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        EXEC sys.sp_set_session_context @key = N'DivPACSUserId', @value = NULL;
        THROW;
    END CATCH

    SELECT @Result AS Result;
END
GO

GRANT SELECT, INSERT, UPDATE ON dbo.DicomStudies TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE ON dbo.DicomSeries TO [$(APP_LOGIN)];
GRANT SELECT, INSERT ON dbo.DicomInstances TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.usp_DicomStudies_Delete TO [$(APP_LOGIN)];
GO

/* ---------- Privileges ---------- */

MERGE dbo.Privileges AS target
USING (VALUES
    ('IMAGES_VIEW',   N'Can view images',   N'Images', N'Open DICOM studies in the worklist and the viewer.',                   160),
    ('IMAGES_UPLOAD', N'Can upload images', N'Images', N'Send DICOM files to DivPACS and link them to an order.',                170),
    ('IMAGES_EDIT',   N'Can link images',   N'Images', N'Link an unmatched study to an order and patient.',                      180),
    ('IMAGES_DELETE', N'Can delete images', N'Images', N'Remove a DICOM study and its files.',                                   190)
) AS source (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
ON target.PrivilegeCode = source.PrivilegeCode
WHEN MATCHED THEN UPDATE SET PrivilegeName = source.PrivilegeName, Category = source.Category,
                             Description = source.Description, SortOrder = source.SortOrder
WHEN NOT MATCHED THEN INSERT (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
                      VALUES (source.PrivilegeCode, source.PrivilegeName, source.Category, source.Description, source.SortOrder);
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, m.PrivilegeCode
FROM (VALUES
    (N'RADIOLOGIST', 'IMAGES_VIEW'), (N'RADIOLOGIST', 'IMAGES_EDIT'),
    (N'TECHNOLOGIST', 'IMAGES_VIEW'), (N'TECHNOLOGIST', 'IMAGES_UPLOAD'), (N'TECHNOLOGIST', 'IMAGES_EDIT'),
    (N'REFERRING', 'IMAGES_VIEW'),
    (N'PACS_ADMIN', 'IMAGES_VIEW'), (N'PACS_ADMIN', 'IMAGES_UPLOAD'), (N'PACS_ADMIN', 'IMAGES_EDIT'), (N'PACS_ADMIN', 'IMAGES_DELETE'),
    (N'RECEPTION', 'IMAGES_VIEW'), (N'MANAGER', 'IMAGES_VIEW')
) AS m (RoleCode, PrivilegeCode)
JOIN dbo.Roles r ON r.RoleCode = m.RoleCode
WHERE NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges x WHERE x.RoleId = r.RoleId AND x.PrivilegeCode = m.PrivilegeCode);

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, p.PrivilegeCode
FROM dbo.Roles r CROSS JOIN dbo.Privileges p
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges x WHERE x.RoleId = r.RoleId AND x.PrivilegeCode = p.PrivilegeCode);
GO

PRINT 'DICOM studies write IMG^STORED events to EVENT_QUEUE';
GO
