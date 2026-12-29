-- Only a reviewed import or an authenticated enrolment may create a mapping.
-- A session lookup never rewrites an owner, even on an issuer change.
CREATE TABLE identity_map (
  issuer TEXT NOT NULL CHECK (issuer GLOB 'https://?*' AND instr(issuer, '|') = 0),
  subject TEXT NOT NULL CHECK (length(subject) > 0 AND subject NOT GLOB '*[^A-Za-z0-9_-]*'),
  owner TEXT NOT NULL UNIQUE CHECK (owner = issuer || '|' || subject),
  source TEXT NOT NULL CHECK (source IN ('import', 'enrolment')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (issuer, subject)
) STRICT;

-- Opaque user-provided legacy strings are not login identities.
-- Keep them for reconciliation. Never match names, emails, or avatars.
CREATE TABLE legacy_identities (
  owner TEXT PRIMARY KEY CHECK (length(owner) > 0),
  category TEXT NOT NULL CHECK (category IN ('github', 'unresolved')),
  CHECK (category <> 'github' OR (
    owner GLOB 'github:user:[0-9]*' AND substr(owner, 13) NOT GLOB '*[^0-9]*'
  ))
) STRICT;

CREATE TRIGGER identity_not_legacy BEFORE INSERT ON identity_map
WHEN EXISTS (SELECT 1 FROM legacy_identities WHERE owner = NEW.owner)
  OR EXISTS (SELECT 1 FROM identity_map WHERE owner = NEW.owner)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_CONFLICT');
END;
CREATE TRIGGER legacy_not_identity BEFORE INSERT ON legacy_identities
WHEN EXISTS (SELECT 1 FROM identity_map WHERE owner = NEW.owner)
  OR EXISTS (SELECT 1 FROM legacy_identities WHERE owner = NEW.owner)
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_CONFLICT');
END;
CREATE TRIGGER identity_no_update BEFORE UPDATE ON identity_map
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_CONFLICT');
END;
CREATE TRIGGER legacy_no_update BEFORE UPDATE ON legacy_identities
BEGIN
  SELECT RAISE(ABORT, 'IDENTITY_CONFLICT');
END;
