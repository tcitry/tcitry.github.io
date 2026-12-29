-- Single-shard token buckets. Refill is continuous, in UTC milliseconds.
CREATE TABLE rate_limit_policies (
  name TEXT PRIMARY KEY,
  per_minute INTEGER NOT NULL CHECK (per_minute > 0),
  capacity INTEGER NOT NULL CHECK (capacity > 0)
) STRICT;

INSERT INTO rate_limit_policies (name, per_minute, capacity) VALUES
  ('readerWrites', 60, 30),
  ('commentWrites', 6, 3),
  ('likes', 30, 10),
  ('commentAvatarSync', 2, 1),
  ('commentUploads', 12, 8),
  ('consultationWrites', 30, 10),
  ('assistantQuestions', 12, 4),
  ('assistantThreads', 6, 3);

-- Retain the exact owner from the source even before identity reconciliation.
CREATE TABLE rate_limits (
  name TEXT NOT NULL REFERENCES rate_limit_policies(name),
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  value REAL NOT NULL CHECK (value >= 0),
  ts INTEGER NOT NULL CHECK (ts >= 0),
  PRIMARY KEY (name, owner)
) STRICT;

-- Verify an import before ON CONFLICT DO NOTHING can hide differences.
CREATE TRIGGER rate_limit_seed BEFORE INSERT ON rate_limits
BEGIN
  SELECT RAISE(ABORT, 'RATE_LIMIT_SEED_INVALID') WHERE NOT EXISTS (
    SELECT 1 FROM rate_limit_policies WHERE name = NEW.name AND NEW.value BETWEEN 0 AND capacity
  );
  SELECT RAISE(ABORT, 'RATE_LIMIT_SEED_CONFLICT') WHERE EXISTS (
    SELECT 1 FROM rate_limits WHERE name = NEW.name AND owner = NEW.owner
      AND (value <> NEW.value OR ts <> NEW.ts)
  );
END;

-- A receipt is independent of the lifetime of the affected resource, session,
-- bucket and any transient outbox entry. No automatic expiry or cascade.
CREATE TABLE rate_limit_charges (
  name TEXT NOT NULL REFERENCES rate_limit_policies(name),
  owner TEXT NOT NULL CHECK (length(owner) > 0),
  operation_id TEXT NOT NULL CHECK (length(operation_id) > 0),
  ts INTEGER NOT NULL CHECK (ts >= 0),
  PRIMARY KEY (name, owner, operation_id)
) STRICT;

CREATE TRIGGER rate_limit_charge_no_delete BEFORE DELETE ON rate_limit_charges
BEGIN
  SELECT RAISE(ABORT, 'RATE_LIMIT_RECEIPT_IMMUTABLE');
END;
CREATE TRIGGER rate_limit_charge_no_update BEFORE UPDATE ON rate_limit_charges
BEGIN
  SELECT RAISE(ABORT, 'RATE_LIMIT_RECEIPT_IMMUTABLE');
END;

CREATE TRIGGER rate_limit_exhausted BEFORE UPDATE OF value ON rate_limits
WHEN NEW.value < 0
BEGIN
  SELECT RAISE(ABORT, 'RATE_LIMITED');
END;

-- Reject replays before testing the balance. Aborting the whole caller batch
-- keeps retries from executing a second business mutation for a single charge.
CREATE TRIGGER rate_limit_charge BEFORE INSERT ON rate_limit_charges
BEGIN
  SELECT RAISE(ABORT, 'RATE_LIMIT_REPLAY') WHERE EXISTS (
    SELECT 1 FROM rate_limit_charges
    WHERE name = NEW.name AND owner = NEW.owner AND operation_id = NEW.operation_id
  );

  INSERT INTO rate_limits (name, owner, value, ts)
  SELECT NEW.name, NEW.owner, (SELECT capacity FROM rate_limit_policies WHERE name = NEW.name), NEW.ts
  WHERE NOT EXISTS (SELECT 1 FROM rate_limits WHERE name = NEW.name AND owner = NEW.owner);

  UPDATE rate_limits SET
    value = min(
      (SELECT capacity FROM rate_limit_policies WHERE name = NEW.name),
      value + max(0, NEW.ts - ts) * (SELECT per_minute / 60000.0 FROM rate_limit_policies WHERE name = NEW.name)
    ) - 1,
    ts = max(ts, NEW.ts)
  WHERE name = NEW.name AND owner = NEW.owner;
END;
