-- DivPACS: let administrators add and edit imaging facilities and locations from the application (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

GRANT INSERT, UPDATE ON dbo.ImagingFacilities TO [$(APP_LOGIN)];
GRANT INSERT, UPDATE ON dbo.Locations TO [$(APP_LOGIN)];
-- A facility's modality list is replaced as a whole when it is edited.
GRANT INSERT, DELETE ON dbo.LocationModalities TO [$(APP_LOGIN)];
GO

PRINT 'Application can now add and edit imaging facilities and locations';
GO
