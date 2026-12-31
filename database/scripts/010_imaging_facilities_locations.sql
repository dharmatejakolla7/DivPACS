-- DivPACS: imaging facilities, their locations with modalities, and user membership in imaging facilities (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Imaging facilities ---------- */

IF OBJECT_ID(N'dbo.ImagingFacilities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ImagingFacilities
    (
        ImagingFacilityId        INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ImagingFacilities PRIMARY KEY,
        ImagingFacilityName      NVARCHAR(200) NOT NULL CONSTRAINT UQ_ImagingFacilities_ImagingFacilityName UNIQUE,
        -- DICOM Issuer of Patient ID (0010,0021): LO, at most 64 characters, no backslash.
        IssuerOfPatientId NVARCHAR(64)  NOT NULL CONSTRAINT UQ_ImagingFacilities_IssuerOfPatientId UNIQUE
                          CONSTRAINT CK_ImagingFacilities_IssuerOfPatientId
                          CHECK (LEN(LTRIM(RTRIM(IssuerOfPatientId))) > 0 AND IssuerOfPatientId NOT LIKE N'%\%'),
        AddressLine1      NVARCHAR(200) NULL,
        AddressLine2      NVARCHAR(200) NULL,
        City              NVARCHAR(100) NULL,
        StateProvince     NVARCHAR(100) NULL,
        PostalCode        NVARCHAR(20)  NULL,
        Country           NVARCHAR(100) NULL,
        ContactName       NVARCHAR(150) NULL,
        ContactTitle      NVARCHAR(100) NULL,
        ContactPhone      NVARCHAR(30)  NULL,
        ContactEmail      NVARCHAR(256) NULL,
        IsActive          BIT           NOT NULL CONSTRAINT DF_ImagingFacilities_IsActive DEFAULT 1,
        CreatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_ImagingFacilities_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_ImagingFacilities_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID  INT           NULL CONSTRAINT FK_ImagingFacilities_LastUpdateUser REFERENCES dbo.Users (UserId),
        RowVer            ROWVERSION    NOT NULL
    );
    PRINT 'Created table dbo.ImagingFacilities';
END
GO

/* ---------- User membership in imaging facilities, with a role per imaging facility ---------- */

IF OBJECT_ID(N'dbo.UserImagingFacilities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.UserImagingFacilities
    (
        UserId     INT          NOT NULL CONSTRAINT FK_UserImagingFacilities_Users REFERENCES dbo.Users (UserId),
        ImagingFacilityId INT          NOT NULL CONSTRAINT FK_UserImagingFacilities_ImagingFacilities REFERENCES dbo.ImagingFacilities (ImagingFacilityId),
        RoleId     INT          NOT NULL CONSTRAINT FK_UserImagingFacilities_Roles REFERENCES dbo.Roles (RoleId),
        CreatedAt  DATETIME2(3) NOT NULL CONSTRAINT DF_UserImagingFacilities_CreatedAt DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_UserImagingFacilities PRIMARY KEY (UserId, ImagingFacilityId)
    );
    CREATE INDEX IX_UserImagingFacilities_ImagingFacilityId ON dbo.UserImagingFacilities (ImagingFacilityId) INCLUDE (RoleId);
    CREATE INDEX IX_UserImagingFacilities_RoleId ON dbo.UserImagingFacilities (RoleId);
    PRINT 'Created table dbo.UserImagingFacilities';
END
GO

-- Set whenever the application changes a user's imaging facilities, so the Users trigger records an UPDATED event.
IF COL_LENGTH(N'dbo.Users', N'MembershipsUpdatedAt') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD MembershipsUpdatedAt DATETIME2(3) NULL;
    PRINT 'Added column dbo.Users.MembershipsUpdatedAt';
END
GO

/* ---------- Modalities (DICOM Modality codes, attribute 0008,0060) ---------- */

IF OBJECT_ID(N'dbo.Modalities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Modalities
    (
        ModalityCode VARCHAR(16)   NOT NULL CONSTRAINT PK_Modalities PRIMARY KEY,
        ModalityName NVARCHAR(100) NOT NULL,
        IsActive     BIT           NOT NULL CONSTRAINT DF_Modalities_IsActive DEFAULT 1
    );
    PRINT 'Created table dbo.Modalities';
END
GO

MERGE dbo.Modalities AS target
USING (VALUES
    ('CR', N'Computed Radiography'),
    ('CT', N'Computed Tomography'),
    ('DX', N'Digital Radiography'),
    ('ES', N'Endoscopy'),
    ('IO', N'Intra-oral Radiography'),
    ('MG', N'Mammography'),
    ('MR', N'Magnetic Resonance'),
    ('NM', N'Nuclear Medicine'),
    ('OP', N'Ophthalmic Photography'),
    ('PT', N'Positron Emission Tomography (PET)'),
    ('PX', N'Panoramic X-Ray'),
    ('RF', N'Radio Fluoroscopy'),
    ('SM', N'Slide Microscopy'),
    ('US', N'Ultrasound'),
    ('XA', N'X-Ray Angiography'),
    ('XC', N'External-camera Photography'),
    ('OT', N'Other')
) AS source (ModalityCode, ModalityName)
ON target.ModalityCode = source.ModalityCode
WHEN NOT MATCHED THEN INSERT (ModalityCode, ModalityName) VALUES (source.ModalityCode, source.ModalityName);
GO

/* ---------- Imaging facilities and the modalities each one has ---------- */

IF OBJECT_ID(N'dbo.Locations', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Locations
    (
        LocationId       INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Locations PRIMARY KEY,
        LocationName     NVARCHAR(200) NOT NULL CONSTRAINT UQ_Locations_LocationName UNIQUE,
        AddressLine1     NVARCHAR(200) NULL,
        AddressLine2     NVARCHAR(200) NULL,
        City             NVARCHAR(100) NULL,
        StateProvince    NVARCHAR(100) NULL,
        PostalCode       NVARCHAR(20)  NULL,
        Country          NVARCHAR(100) NULL,
        IsActive         BIT           NOT NULL CONSTRAINT DF_Locations_IsActive DEFAULT 1,
        CreatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_Locations_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_Locations_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID INT           NULL CONSTRAINT FK_Locations_LastUpdateUser REFERENCES dbo.Users (UserId),
        RowVer           ROWVERSION    NOT NULL
    );
    PRINT 'Created table dbo.Locations';
END
GO

IF OBJECT_ID(N'dbo.LocationModalities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.LocationModalities
    (
        LocationId   INT         NOT NULL CONSTRAINT FK_LocationModalities_Facility
                     REFERENCES dbo.Locations (LocationId) ON DELETE CASCADE,
        ModalityCode VARCHAR(16) NOT NULL CONSTRAINT FK_LocationModalities_Modality
                     REFERENCES dbo.Modalities (ModalityCode),
        CONSTRAINT PK_LocationModalities PRIMARY KEY (LocationId, ModalityCode)
    );
    CREATE INDEX IX_LocationModalities_ModalityCode ON dbo.LocationModalities (ModalityCode);
    PRINT 'Created table dbo.LocationModalities';
END
GO

/* ---------- Starting imaging facility: every existing user must belong to at least one ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.ImagingFacilities)
BEGIN
    INSERT INTO dbo.ImagingFacilities (ImagingFacilityName, IssuerOfPatientId) VALUES (N'Main Imaging Facility', N'MAIN');

    -- Direct insert into UserImagingFacilities: no EVENT_QUEUE rows are written for this one-time assignment.
    INSERT INTO dbo.UserImagingFacilities (UserId, ImagingFacilityId, RoleId)
    SELECT u.UserId, h.ImagingFacilityId, u.RoleId
    FROM dbo.Users u
    CROSS JOIN dbo.ImagingFacilities h
    WHERE h.IssuerOfPatientId = N'MAIN'
      AND NOT EXISTS (SELECT 1 FROM dbo.UserImagingFacilities uh WHERE uh.UserId = u.UserId);

    PRINT CONCAT('Created "Main Imaging Facility" and assigned ', @@ROWCOUNT, ' existing users to it with their current role');
END
GO

/* ---------- Application permissions ---------- */

GRANT SELECT ON dbo.ImagingFacilities TO [$(APP_LOGIN)];
GRANT SELECT ON dbo.Modalities TO [$(APP_LOGIN)];
GRANT SELECT ON dbo.Locations TO [$(APP_LOGIN)];
GRANT SELECT ON dbo.LocationModalities TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.UserImagingFacilities TO [$(APP_LOGIN)];
GO

PRINT 'Imaging facilities, locations and user memberships are in place';
GO
