-- DivPACS: every location belongs to one imaging facility (idempotent).
--   * dbo.Locations.ImagingFacilityId links the center to its imaging facility.
--   * Center names are unique within an imaging facility rather than across DivPACS.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Locations', N'ImagingFacilityId') IS NULL
BEGIN
    ALTER TABLE dbo.Locations ADD ImagingFacilityId INT NULL
        CONSTRAINT FK_Locations_ImagingFacilities REFERENCES dbo.ImagingFacilities (ImagingFacilityId);
    PRINT 'Added column dbo.Locations.ImagingFacilityId';
END
GO

IF EXISTS (SELECT 1 FROM dbo.Locations WHERE ImagingFacilityId IS NULL)
    PRINT 'WARNING: some locations have no imaging facility. Set dbo.Locations.ImagingFacilityId for them and run setup again.';
ELSE IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.Locations') AND name = N'ImagingFacilityId' AND is_nullable = 1)
BEGIN
    ALTER TABLE dbo.Locations ALTER COLUMN ImagingFacilityId INT NOT NULL;
    PRINT 'dbo.Locations.ImagingFacilityId is now required';
END
GO

IF OBJECT_ID(N'dbo.UQ_Locations_LocationName', N'UQ') IS NOT NULL
BEGIN
    ALTER TABLE dbo.Locations DROP CONSTRAINT UQ_Locations_LocationName;
    PRINT 'Dropped DivPACS-wide unique location name';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_Locations_ImagingFacility_LocationName' AND object_id = OBJECT_ID(N'dbo.Locations'))
BEGIN
    CREATE UNIQUE INDEX UX_Locations_ImagingFacility_LocationName ON dbo.Locations (ImagingFacilityId, LocationName);
    PRINT 'Location names are unique within each imaging facility';
END
GO

PRINT 'Locations belong to imaging facilities';
GO
