-- DivPACS: orders, with per-imaging-facility order statuses and priorities (idempotent).
--   * Every order belongs to one imaging facility. Its status, priority, procedure code and diagnosis code must be that
--     imaging facility's own (composite foreign keys on ImagingFacilityId).
--   * InternalPatientId, IssuerOfPatientId and PatientId must match one patient row; a change of PatientId on the
--     patient is carried to their orders, and deleting the patient deletes their orders.
--   * LocationName is free text: the application checks it against the imaging facility's locations, rows
--     written directly to the database may hold any name.
--   * CustomField1-10 are reserved for fields configured later; 8-10 hold long text (NVARCHAR(MAX)).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Order statuses and priorities (each imaging facility keeps its own) ---------- */

IF OBJECT_ID(N'dbo.OrderStatuses', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.OrderStatuses
    (
        OrderStatusId    INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OrderStatuses PRIMARY KEY,
        ImagingFacilityId       INT           NOT NULL CONSTRAINT FK_OrderStatuses_ImagingFacilities REFERENCES dbo.ImagingFacilities (ImagingFacilityId),
        StatusCode       NVARCHAR(20)  NOT NULL,
        StatusName       NVARCHAR(60)  NOT NULL,
        SortOrder        INT           NOT NULL CONSTRAINT DF_OrderStatuses_SortOrder DEFAULT 100,
        Color            VARCHAR(10)   NOT NULL CONSTRAINT DF_OrderStatuses_Color DEFAULT 'slate'
                         CONSTRAINT CK_OrderStatuses_Color CHECK (Color IN ('teal', 'blue', 'violet', 'amber', 'rose', 'green', 'slate')),
        -- A final status (e.g. Reported, Cancelled) closes the order.
        IsFinal          BIT           NOT NULL CONSTRAINT DF_OrderStatuses_IsFinal DEFAULT 0,
        IsActive         BIT           NOT NULL CONSTRAINT DF_OrderStatuses_IsActive DEFAULT 1,
        CreatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderStatuses_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderStatuses_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID INT           NULL,
        RowVer           ROWVERSION    NOT NULL
    );
    CREATE UNIQUE INDEX UX_OrderStatuses_ImagingFacility_Code ON dbo.OrderStatuses (ImagingFacilityId, StatusCode);
    CREATE UNIQUE INDEX UX_OrderStatuses_ImagingFacility_Id ON dbo.OrderStatuses (ImagingFacilityId, OrderStatusId);
    PRINT 'Created table dbo.OrderStatuses';
END
GO

IF OBJECT_ID(N'dbo.OrderPriorities', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.OrderPriorities
    (
        OrderPriorityId  INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OrderPriorities PRIMARY KEY,
        ImagingFacilityId       INT           NOT NULL CONSTRAINT FK_OrderPriorities_ImagingFacilities REFERENCES dbo.ImagingFacilities (ImagingFacilityId),
        PriorityCode     NVARCHAR(20)  NOT NULL,
        PriorityName     NVARCHAR(60)  NOT NULL,
        SortOrder        INT           NOT NULL CONSTRAINT DF_OrderPriorities_SortOrder DEFAULT 100,
        Color            VARCHAR(10)   NOT NULL CONSTRAINT DF_OrderPriorities_Color DEFAULT 'slate'
                         CONSTRAINT CK_OrderPriorities_Color CHECK (Color IN ('teal', 'blue', 'violet', 'amber', 'rose', 'green', 'slate')),
        IsActive         BIT           NOT NULL CONSTRAINT DF_OrderPriorities_IsActive DEFAULT 1,
        CreatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderPriorities_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderPriorities_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID INT           NULL,
        RowVer           ROWVERSION    NOT NULL
    );
    CREATE UNIQUE INDEX UX_OrderPriorities_ImagingFacility_Code ON dbo.OrderPriorities (ImagingFacilityId, PriorityCode);
    CREATE UNIQUE INDEX UX_OrderPriorities_ImagingFacility_Id ON dbo.OrderPriorities (ImagingFacilityId, OrderPriorityId);
    PRINT 'Created table dbo.OrderPriorities';
END
GO

/* ---------- Keys the orders table refers to ---------- */

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.Patients') AND name = N'UX_Patients_Id_Issuer_PatientId')
    CREATE UNIQUE INDEX UX_Patients_Id_Issuer_PatientId ON dbo.Patients (InternalPatientId, IssuerOfPatientId, PatientId);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.ProcedureCodes') AND name = N'UX_ProcedureCodes_ImagingFacility_Id')
    CREATE UNIQUE INDEX UX_ProcedureCodes_ImagingFacility_Id ON dbo.ProcedureCodes (ImagingFacilityId, ProcedureCodeId);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id = OBJECT_ID(N'dbo.DiagnosisCodes') AND name = N'UX_DiagnosisCodes_ImagingFacility_Id')
    CREATE UNIQUE INDEX UX_DiagnosisCodes_ImagingFacility_Id ON dbo.DiagnosisCodes (ImagingFacilityId, DiagnosisCodeId);
GO

IF OBJECT_ID(N'dbo.AccessionNumberSeq', N'SO') IS NULL
BEGIN
    CREATE SEQUENCE dbo.AccessionNumberSeq AS BIGINT START WITH 1000001 INCREMENT BY 1 NO CYCLE;
    PRINT 'Created sequence dbo.AccessionNumberSeq';
END
GO

/* ---------- Orders ---------- */

IF OBJECT_ID(N'dbo.Orders', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.Orders
    (
        InternalOrderId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_Orders PRIMARY KEY,
        ImagingFacilityId        INT            NOT NULL CONSTRAINT FK_Orders_ImagingFacilities REFERENCES dbo.ImagingFacilities (ImagingFacilityId),
        InternalPatientId BIGINT         NOT NULL,
        PatientId         NVARCHAR(64)   NOT NULL,
        IssuerOfPatientId NVARCHAR(64)   NOT NULL,
        -- DICOM Accession Number (0008,0050) is at most 16 characters. Generated when not supplied.
        AccessionNumber   NVARCHAR(16)   NOT NULL
                          CONSTRAINT DF_Orders_AccessionNumber DEFAULT (CONCAT(N'ACC', NEXT VALUE FOR dbo.AccessionNumberSeq)),
        LocationName NVARCHAR(200)  NULL,
        OrderStatusId     INT            NOT NULL,
        OrderPriorityId   INT            NOT NULL,
        ProcedureCodeId   INT            NULL,
        DiagnosisCodeId   INT            NULL,
        OrderDescription  NVARCHAR(300)  NULL,
        OrderDateTime     DATETIME2(0)   NOT NULL CONSTRAINT DF_Orders_OrderDateTime DEFAULT SYSUTCDATETIME(),
        StudyDateTime     DATETIME2(0)   NULL,
        History           NVARCHAR(4000) NULL,
        Comments          NVARCHAR(4000) NULL,
        ClinicalNotes     NVARCHAR(MAX)  NULL,
        ChargePosted      BIT            NOT NULL CONSTRAINT DF_Orders_ChargePosted DEFAULT 0,

        CustomField1      NVARCHAR(400)  NULL,
        CustomField2      NVARCHAR(400)  NULL,
        CustomField3      NVARCHAR(400)  NULL,
        CustomField4      NVARCHAR(400)  NULL,
        CustomField5      NVARCHAR(400)  NULL,
        CustomField6      NVARCHAR(400)  NULL,
        CustomField7      NVARCHAR(400)  NULL,
        CustomField8      NVARCHAR(MAX)  NULL,
        CustomField9      NVARCHAR(MAX)  NULL,
        CustomField10     NVARCHAR(MAX)  NULL,

        CreatedAt         DATETIME2(3)   NOT NULL CONSTRAINT DF_Orders_CreatedAt DEFAULT SYSUTCDATETIME(),
        CreatedBy         INT            NULL,
        UpdatedAt         DATETIME2(3)   NOT NULL CONSTRAINT DF_Orders_UpdatedAt DEFAULT SYSUTCDATETIME(),
        -- No foreign key: the id is kept as history even after that user account is deleted.
        LASTUPDATEUSERID  INT            NULL,
        RowVer            ROWVERSION     NOT NULL,

        CONSTRAINT FK_Orders_Patients FOREIGN KEY (InternalPatientId, IssuerOfPatientId, PatientId)
            REFERENCES dbo.Patients (InternalPatientId, IssuerOfPatientId, PatientId) ON UPDATE CASCADE ON DELETE CASCADE,
        CONSTRAINT FK_Orders_OrderStatuses FOREIGN KEY (ImagingFacilityId, OrderStatusId) REFERENCES dbo.OrderStatuses (ImagingFacilityId, OrderStatusId),
        CONSTRAINT FK_Orders_OrderPriorities FOREIGN KEY (ImagingFacilityId, OrderPriorityId) REFERENCES dbo.OrderPriorities (ImagingFacilityId, OrderPriorityId),
        CONSTRAINT FK_Orders_ProcedureCodes FOREIGN KEY (ImagingFacilityId, ProcedureCodeId) REFERENCES dbo.ProcedureCodes (ImagingFacilityId, ProcedureCodeId),
        CONSTRAINT FK_Orders_DiagnosisCodes FOREIGN KEY (ImagingFacilityId, DiagnosisCodeId) REFERENCES dbo.DiagnosisCodes (ImagingFacilityId, DiagnosisCodeId)
    );
    CREATE UNIQUE INDEX UX_Orders_ImagingFacility_Accession ON dbo.Orders (ImagingFacilityId, AccessionNumber);
    CREATE INDEX IX_Orders_ImagingFacility_OrderDateTime ON dbo.Orders (ImagingFacilityId, OrderDateTime DESC);
    CREATE INDEX IX_Orders_Patient ON dbo.Orders (InternalPatientId);
    PRINT 'Created table dbo.Orders';
END
GO

/* ---------- Standard statuses and priorities ---------- */

CREATE OR ALTER PROCEDURE dbo.usp_ImagingFacility_SeedOrderLists
    @ImagingFacilityId INT
AS
BEGIN
    SET NOCOUNT ON;

    INSERT INTO dbo.OrderStatuses (ImagingFacilityId, StatusCode, StatusName, SortOrder, Color, IsFinal)
    SELECT @ImagingFacilityId, s.Code, s.Name, s.SortOrder, s.Color, s.IsFinal
    FROM (VALUES
        (N'ORDERED',     N'Ordered',     10, 'blue',   0),
        (N'SCHEDULED',   N'Scheduled',   20, 'violet', 0),
        (N'ARRIVED',     N'Arrived',     30, 'teal',   0),
        (N'IN_PROGRESS', N'In progress', 40, 'amber',  0),
        (N'COMPLETED',   N'Completed',   50, 'green',  0),
        (N'REPORTED',    N'Reported',    60, 'slate',  1),
        (N'CANCELLED',   N'Cancelled',   90, 'rose',   1)
    ) AS s (Code, Name, SortOrder, Color, IsFinal)
    WHERE NOT EXISTS (SELECT 1 FROM dbo.OrderStatuses x WHERE x.ImagingFacilityId = @ImagingFacilityId AND x.StatusCode = s.Code);

    INSERT INTO dbo.OrderPriorities (ImagingFacilityId, PriorityCode, PriorityName, SortOrder, Color)
    SELECT @ImagingFacilityId, s.Code, s.Name, s.SortOrder, s.Color
    FROM (VALUES
        (N'STAT',    N'Stat',          10, 'rose'),
        (N'ASAP',    N'ASAP',          20, 'amber'),
        (N'ROUTINE', N'Routine',       30, 'teal'),
        (N'PREOP',   N'Pre-operative', 40, 'violet')
    ) AS s (Code, Name, SortOrder, Color)
    WHERE NOT EXISTS (SELECT 1 FROM dbo.OrderPriorities x WHERE x.ImagingFacilityId = @ImagingFacilityId AND x.PriorityCode = s.Code);
END
GO

CREATE OR ALTER TRIGGER dbo.TR_ImagingFacilities_SeedOrderLists
ON dbo.ImagingFacilities
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @Id INT;
    DECLARE imagingFacilities CURSOR LOCAL FAST_FORWARD FOR SELECT ImagingFacilityId FROM inserted;
    OPEN imagingFacilities;
    FETCH NEXT FROM imagingFacilities INTO @Id;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        EXEC dbo.usp_ImagingFacility_SeedOrderLists @ImagingFacilityId = @Id;
        FETCH NEXT FROM imagingFacilities INTO @Id;
    END
    CLOSE imagingFacilities;
    DEALLOCATE imagingFacilities;
END
GO

-- Existing imaging facilities that have neither list yet (so deleted entries are not added back on a re-run).
DECLARE @Id INT;
DECLARE existing CURSOR LOCAL FAST_FORWARD FOR
    SELECT h.ImagingFacilityId FROM dbo.ImagingFacilities h
    WHERE NOT EXISTS (SELECT 1 FROM dbo.OrderStatuses s WHERE s.ImagingFacilityId = h.ImagingFacilityId)
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderPriorities p WHERE p.ImagingFacilityId = h.ImagingFacilityId);
OPEN existing;
FETCH NEXT FROM existing INTO @Id;
WHILE @@FETCH_STATUS = 0
BEGIN
    EXEC dbo.usp_ImagingFacility_SeedOrderLists @ImagingFacilityId = @Id;
    PRINT CONCAT('Added standard order statuses and priorities to imaging facility ', @Id);
    FETCH NEXT FROM existing INTO @Id;
END
CLOSE existing;
DEALLOCATE existing;
GO

/* ---------- Privilege to see orders ---------- */

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'ORDERS_ACCESS')
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('ORDERS_ACCESS', N'Can access orders', N'Orders', N'Open the Orders screen and view an imaging facility''s orders.', 95);
GO

-- Roles that could already add, change or delete orders can now see them (the Orders screen did not exist).
IF NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges WHERE PrivilegeCode = 'ORDERS_ACCESS')
    INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
    SELECT DISTINCT rp.RoleId, 'ORDERS_ACCESS'
    FROM dbo.RolePrivileges rp
    WHERE rp.PrivilegeCode IN ('ORDERS_ADD', 'ORDERS_EDIT', 'ORDERS_DELETE');
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, 'ORDERS_ACCESS'
FROM dbo.Roles r
WHERE r.RoleCode = N'ADMIN'
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'ORDERS_ACCESS');
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.Orders TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.OrderStatuses TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.OrderPriorities TO [$(APP_LOGIN)];
GRANT UPDATE ON OBJECT::dbo.AccessionNumberSeq TO [$(APP_LOGIN)];
GO

PRINT 'Orders, order statuses and order priorities are in place';
GO
