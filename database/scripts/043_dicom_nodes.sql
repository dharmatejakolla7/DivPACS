/* 043_dicom_nodes.sql
   DICOM stations ("nodes") of a location: the other DICOM applications and devices (modalities, PACS, workstations)
   that this system may receive images from or send images to.

   Idempotent: safe to re-run.
*/
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.DicomNodes', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DicomNodes (
        DicomNodeId       INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DicomNodes PRIMARY KEY,
        LocationId        INT NOT NULL
            CONSTRAINT FK_DicomNodes_Locations REFERENCES dbo.Locations (LocationId) ON DELETE CASCADE,
        NodeName          NVARCHAR(100) NOT NULL,
        AeTitle           VARCHAR(16) NOT NULL,
        HostName          NVARCHAR(255) NULL,
        Port              INT NULL,
        ModalityCode      VARCHAR(16) NULL
            CONSTRAINT FK_DicomNodes_Modalities REFERENCES dbo.Modalities (ModalityCode),
        Description       NVARCHAR(500) NULL,
        AllowReceive      BIT NOT NULL CONSTRAINT DF_DicomNodes_AllowReceive DEFAULT (1),
        AllowSend         BIT NOT NULL CONSTRAINT DF_DicomNodes_AllowSend DEFAULT (0),
        IsActive          BIT NOT NULL CONSTRAINT DF_DicomNodes_IsActive DEFAULT (1),
        LastVerifiedAt    DATETIMEOFFSET(0) NULL,
        LastVerifyOk      BIT NULL,
        LastVerifyMessage NVARCHAR(300) NULL,
        CreatedAt         DATETIMEOFFSET(0) NOT NULL CONSTRAINT DF_DicomNodes_CreatedAt DEFAULT (SYSDATETIMEOFFSET()),
        UpdatedAt         DATETIMEOFFSET(0) NOT NULL CONSTRAINT DF_DicomNodes_UpdatedAt DEFAULT (SYSDATETIMEOFFSET()),
        LASTUPDATEUSERID  INT NULL,
        CONSTRAINT CK_DicomNodes_Port CHECK (Port IS NULL OR Port BETWEEN 1 AND 65535),
        CONSTRAINT CK_DicomNodes_Direction CHECK (AllowReceive = 1 OR AllowSend = 1)
    );
    PRINT 'Created table dbo.DicomNodes';
END
GO

-- One station name per location.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_DicomNodes_Location_NodeName' AND object_id = OBJECT_ID(N'dbo.DicomNodes'))
    CREATE UNIQUE INDEX UX_DicomNodes_Location_NodeName ON dbo.DicomNodes (LocationId, NodeName);
GO

-- An AE title identifies a sender, so it is unique across every location (the column collation is case-insensitive).
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_DicomNodes_AeTitle' AND object_id = OBJECT_ID(N'dbo.DicomNodes'))
    CREATE UNIQUE INDEX UX_DicomNodes_AeTitle ON dbo.DicomNodes (AeTitle);
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.DicomNodes TO [$(APP_LOGIN)];
GO
