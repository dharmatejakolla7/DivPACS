-- DivPACS: radiologists write or dictate a report on an order and it is stored in dbo.OrderResults (idempotent).
--   * "Can report on orders" (ORDER_RESULTS_ADD): save a preliminary report or sign a final one at an imaging facility.
--     On first run the System Administrator and Radiologist roles get it.
--   * dbo.usp_OrderResults_Save stores the report as a TEXT result (ResultSource = MANUAL). The existing
--     triggers on dbo.OrderResults queue the ORU^R01 event and write the audit row.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'ORDER_RESULTS_ADD')
BEGIN
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('ORDER_RESULTS_ADD', N'Can report on orders', N'Orders',
            N'Type or dictate a report on an order in the image viewer, save it as preliminary and sign it as final.', 116);
END
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, 'ORDER_RESULTS_ADD'
FROM dbo.Roles r
WHERE r.RoleCode IN (N'ADMIN', N'RADIOLOGIST')
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'ORDER_RESULTS_ADD');
GO

/*
  @ResultStatus: P = preliminary, F = final, C = corrected (a final report already exists).
  A final or corrected report moves an open order to the imaging facility's REPORTED status.
  Returns one row: InternalResultId.
*/
CREATE OR ALTER PROCEDURE dbo.usp_OrderResults_Save
    @InternalOrderId     BIGINT,
    @ResultStatus        CHAR(1),
    @ResultText          NVARCHAR(MAX),
    @ResultTitle         NVARCHAR(200) = NULL,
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

    EXEC sp_set_session_context N'DivPACSUserId', @ActorId;

    BEGIN TRY
        BEGIN TRAN;

        INSERT INTO dbo.OrderResults
            (InternalOrderId, ImagingFacilityId, InternalPatientId, AccessionNumber, ResultStatus, ResultFormat,
             ResultTitle, ResultText, ResultDateTime, ResultingPhysician, SendingApplication, ResultSource,
             ReceivedAt, LASTUPDATEUSERID)
        VALUES
            (@InternalOrderId, @Facility, @Patient, @Accession, @ResultStatus, 'TEXT',
             NULLIF(LTRIM(RTRIM(@ResultTitle)), N''), @ResultText, SYSDATETIMEOFFSET(),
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
PRINT 'Order reporting ready (ORDER_RESULTS_ADD, usp_OrderResults_Save)';
GO
