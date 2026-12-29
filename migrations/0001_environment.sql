-- Deliberately empty until the target binding has been independently verified.
-- Deploying a new application version must never change a database's stage.
CREATE TABLE backend_environment (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  stage TEXT NOT NULL CHECK (stage IN ('dev', 'preview', 'production'))
) STRICT;

CREATE TRIGGER environment_no_update BEFORE UPDATE ON backend_environment
BEGIN
  SELECT RAISE(ABORT, 'Database stage cannot be changed');
END;
CREATE TRIGGER environment_no_delete BEFORE DELETE ON backend_environment
BEGIN
  SELECT RAISE(ABORT, 'Database stage cannot be removed');
END;
CREATE TRIGGER environment_no_replace BEFORE INSERT ON backend_environment
WHEN EXISTS (SELECT 1 FROM backend_environment)
BEGIN
  SELECT RAISE(ABORT, 'Database stage already set');
END;
