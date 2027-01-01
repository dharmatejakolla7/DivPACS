/* 044_dicom_communication_log.sql
   The DICOM communication log: one row per study received or sent, per request (for example a C-ECHO) and per error,
   with who it was from or to, how many DICOM objects it carried and how long it took.

   Idempotent: safe to re-run.
*/
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.DicomCommunicationLog', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DicomCommunicationLog (
        LogId             BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DicomCommunicationLog PRIMARY KEY,
        LogType           VARCHAR(10)   NOT NULL CONSTRAINT CK_DicomCommunicationLog_Type CHECK (LogType IN ('TRANSMIT', 'RECEIVE', 'REQUEST', 'ERROR')),
        Direction         VARCHAR(3)    NOT NULL CONSTRAINT CK_DicomCommunicationLog_Direction CHECK (Direction IN ('IN', 'OUT')),
        Operation         VARCHAR(20)   NOT NULL,           -- C-STORE, C-ECHO, ASSOCIATION, ...
        OccurredAt        DATETIMEOFFSET(3) NOT NULL CONSTRAINT DF_DicomCommunicationLog_OccurredAt DEFAULT SYSDATETIMEOFFSET(),
        PatientId         NVARCHAR(64)  NULL,
        PatientName       NVARCHAR(200) NULL,
        AccessionNumber   NVARCHAR(64)  NULL,
        StudyInstanceUID  VARCHAR(64)   NULL,
        RemoteAeTitle     VARCHAR(16)   NULL,               -- the station the data came from / went to / the request came from
        RemoteAddress     NVARCHAR(100) NULL,
        LocalAeTitle      VARCHAR(16)   NULL,
        ImagingFacilityId INT           NULL,
        ObjectCount       INT           NOT NULL CONSTRAINT DF_DicomCommunicationLog_ObjectCount DEFAULT 0,
        TotalBytes        BIGINT        NOT NULL CONSTRAINT DF_DicomCommunicationLog_TotalBytes DEFAULT 0,
        DurationMs        INT           NULL,
        Succeeded         BIT           NOT NULL CONSTRAINT DF_DicomCommunicationLog_Succeeded DEFAULT 1,
        Message           NVARCHAR(1000) NULL
    );
    CREATE INDEX IX_DicomCommunicationLog_Type_Time ON dbo.DicomCommunicationLog (LogType, OccurredAt DESC);
    PRINT 'Created table dbo.DicomCommunicationLog';
END
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.DicomCommunicationLog TO [$(APP_LOGIN)];
GO
