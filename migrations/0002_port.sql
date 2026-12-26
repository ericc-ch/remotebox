-- Codes last ten minutes, so the default only fills in ones open right now.
ALTER TABLE enrollments ADD COLUMN port INTEGER NOT NULL DEFAULT 4891;
