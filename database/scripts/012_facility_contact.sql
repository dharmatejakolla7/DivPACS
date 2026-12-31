-- DivPACS: point of contact for locations, matching dbo.ImagingFacilities (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Locations', N'ContactName') IS NULL  ALTER TABLE dbo.Locations ADD ContactName  NVARCHAR(150) NULL;
IF COL_LENGTH(N'dbo.Locations', N'ContactTitle') IS NULL ALTER TABLE dbo.Locations ADD ContactTitle NVARCHAR(100) NULL;
IF COL_LENGTH(N'dbo.Locations', N'ContactPhone') IS NULL ALTER TABLE dbo.Locations ADD ContactPhone NVARCHAR(30)  NULL;
IF COL_LENGTH(N'dbo.Locations', N'ContactEmail') IS NULL ALTER TABLE dbo.Locations ADD ContactEmail NVARCHAR(256) NULL;
GO

PRINT 'dbo.Locations point of contact columns are in place';
GO
