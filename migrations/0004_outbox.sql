-- The event contains only a reference to a business record. The queue gets
-- neither that reference nor the key. All timestamps are UTC milliseconds.
CREATE TABLE outbox (
  id TEXT PRIMARY KEY NOT NULL,
  event_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  not_before INTEGER NOT NULL CHECK (not_before >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'queued', 'inflight', 'accepted', 'skipped', 'dead', 'unknown')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  dispatch_attempts INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_attempts >= 0),
  delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  next_at INTEGER,
  CHECK ((next_at IS NOT NULL) = (status IN ('ready', 'queued', 'inflight')))
) STRICT;

CREATE INDEX outbox_due ON outbox (status, next_at, id);

-- ON CONFLICT DO NOTHING handles an exact retry. Reject a different event
-- before conflict handling so a mismatched business batch cannot commit.
CREATE TRIGGER outbox_conflict BEFORE INSERT ON outbox
WHEN EXISTS (
  SELECT 1 FROM outbox WHERE event_key = NEW.event_key AND
    (kind <> NEW.kind OR resource_id <> NEW.resource_id OR
     revision <> NEW.revision OR not_before <> NEW.not_before)
)
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_KEY_CONFLICT');
END;

CREATE TRIGGER outbox_immutable BEFORE UPDATE OF
  id, event_key, kind, resource_id, revision, not_before, created_at ON outbox
BEGIN
  SELECT RAISE(ABORT, 'OUTBOX_IMMUTABLE');
END;

CREATE TABLE outbox_reviews (
  event_id TEXT NOT NULL REFERENCES outbox(id),
  generation INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('confirm-accepted', 'confirm-rejected', 'replay')),
  actor_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  dispatch_attempts INTEGER NOT NULL,
  delivery_attempts INTEGER NOT NULL,
  PRIMARY KEY (event_id, generation, action)
) STRICT;
