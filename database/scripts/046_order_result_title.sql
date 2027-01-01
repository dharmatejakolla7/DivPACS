-- DivPACS: a report saved from the viewer is titled by its status (idempotent).
--   Preliminary (P), Final (F) or Corrected (C) is stored in dbo.OrderResults.ResultTitle.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

CREATE OR ALTER PROCEDURE dbo.usp_OrderResults_Save
    @InternalOrderId     BIGINT,
    @ResultStatus        CHAR(1),
    @ResultText          NVARCHAR(MAX),
    @ResultingPhysician  NVARCHAR(200) = NULL,
    @ActorId             INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    IF @ResultStatus NOT IN ('P', 'F', 'C') THROW 51000, 'The report status must be P, F or C.', 1;
    IF LEN(LTRIM(RTRIM(ISNULL(@ResultText, N'')))) = 0 THROW 51000, 'The report is empty.', 1;

    DECLARE @Facility INT, @Patient BIGINT, @Accession NVARCHAR(16);
    SELECT @Facility = ImagingFacilityId, @Patient = InternalPatientId, @Accession = AccessionNumber
    FROM dbo.Orders WHERE InternalOrderId = @InternalOrderId;
    IF @Facility IS NULL THROW 51000, 'The order does not exist.', 1;

    DECLARE @Title NVARCHAR(200) = CASE @ResultStatus WHEN 'P' THEN N'Preliminary' WHEN 'F' THEN N'Final' ELSE N'Corrected' END;

    EXEC sp_set_session_context N'DivPACSUserId', @ActorId;

    BEGIN TRY
        BEGIN TRAN;

        INSERT INTO dbo.OrderResults
            (InternalOrderId, ImagingFacilityId, InternalPatientId, AccessionNumber, ResultStatus, ResultFormat,
             ResultTitle, ResultText, ResultDateTime, ResultingPhysician, SendingApplication, ResultSource,
             ReceivedAt, LASTUPDATEUSERID)
        VALUES
            (@InternalOrderId, @Facility, @Patient, @Accession, @ResultStatus, 'TEXT',
             @Title, @ResultText, SYSDATETIMEOFFSET(),
             NULLIF(LTRIM(RTRIM(@ResultingPhysician)), N''), N'DivPACS', 'MANUAL',
             SYSDATETIMEOFFSET(), @ActorId);

        DECLARE @ResultId BIGINT = SCOPE_IDENTITY();

        IF @ResultStatus IN ('F', 'C')
            UPDATE o
            SET OrderStatusId = rs.OrderStatusId, UpdatedAt = SYSDATETIMEOFFSET(), LASTUPDATEUSERID = @ActorId
            FROM dbo.Orders o
            JOIN dbo.OrderStatuses cur ON cur.OrderStatusId = o.OrderStatusId
            JOIN dbo.OrderStatuses rs ON rs.ImagingFacilityId = o.ImagingFacilityId AND rs.StatusCode = N'REPORTED' AND rs.IsActive = 1
            WHERE o.InternalOrderId = @InternalOrderId AND cur.IsFinal = 0;

        COMMIT;
        SELECT @ResultId AS InternalResultId;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        THROW;
    END CATCH
END
GO

GRANT EXECUTE ON OBJECT::dbo.usp_OrderResults_Save TO [$(APP_LOGIN)];
GO
PRINT 'Report title now follows the status (Preliminary / Final / Corrected)';
GO
