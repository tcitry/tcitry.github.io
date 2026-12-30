-- Only the HMAC prefix is searchable. The suffix is authenticated ciphertext
-- bound to the preference owner. Existing envelopes survive preference edits.
CREATE UNIQUE INDEX email_token_digest ON email_preferences(substr(unsubscribe_token,4,64))
  WHERE substr(unsubscribe_token,1,3)='v1.';

-- A change to newsletter or likes must not cancel a pending reply. The
-- first revision is implicit, including for restored historical preferences.
CREATE TABLE email_reply_versions (
  owner TEXT PRIMARY KEY REFERENCES email_preferences(owner) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision>=2)
) STRICT;
CREATE TRIGGER email_reply_revision AFTER UPDATE ON email_preferences
WHEN OLD.enabled<>NEW.enabled OR OLD.comment_reply<>NEW.comment_reply
  OR OLD.email_disabled_at IS NOT NEW.email_disabled_at
  OR OLD.cached_email IS NOT NEW.cached_email OR OLD.unsubscribe_token<>NEW.unsubscribe_token
BEGIN
  INSERT INTO email_reply_versions VALUES(NEW.owner,2)
    ON CONFLICT(owner) DO UPDATE SET revision=revision+1;
END;

-- No implicit opt-in for a freshly restored or otherwise unconfigured DB.
CREATE TABLE email_runtime (
  id INTEGER PRIMARY KEY CHECK (id=1),
  mode TEXT NOT NULL CHECK (mode IN ('active','frozen','source')),
  batch INTEGER NOT NULL CHECK (batch>0)
) STRICT;

-- The frozen inbox has no raw credentials, addresses or mutable preference IDs.
-- Repeated clicks in one freeze share a receipt. A new freeze gets a new batch.
CREATE TABLE email_unsubscribe_inbox (
  seq INTEGER PRIMARY KEY,
  batch INTEGER NOT NULL CHECK (batch>0),
  digest TEXT NOT NULL CHECK (length(digest)=64 AND digest NOT GLOB '*[^a-f0-9]*'),
  category TEXT NOT NULL CHECK (category IN ('all','enabled','commentReply','likes','newComment','newsletter')),
  created_at INTEGER NOT NULL,
  UNIQUE (batch,digest,category)
) STRICT;
CREATE INDEX email_inbox_watermark ON email_unsubscribe_inbox(batch,seq);

-- Rollback to the source replays the entire batch, including any receipts
-- already merged into the unactivated target. Each destination has its own cursor.
CREATE TABLE email_unsubscribe_progress (
  batch INTEGER NOT NULL CHECK (batch>0),
  destination TEXT NOT NULL CHECK (destination IN ('target','source')),
  watermark INTEGER NOT NULL DEFAULT 0 CHECK (watermark>=0),
  PRIMARY KEY (batch,destination)
) STRICT;

-- Never reopen either sender while a confirmed opt-out is outstanding.
CREATE TRIGGER email_merge_guard BEFORE UPDATE OF mode,batch ON email_runtime
WHEN OLD.mode='frozen' AND (
  NEW.batch<>OLD.batch OR (NEW.mode<>'frozen' AND (
    NOT EXISTS (SELECT 1 FROM email_unsubscribe_progress
      WHERE batch=OLD.batch AND destination=CASE NEW.mode WHEN 'active' THEN 'target' ELSE 'source' END
        AND watermark=coalesce((SELECT max(seq) FROM email_unsubscribe_inbox WHERE batch=OLD.batch),0))
    OR (NEW.mode='active' AND EXISTS (
      SELECT 1 FROM email_unsubscribe_progress WHERE batch=OLD.batch AND destination='source'))
  ))
)
BEGIN
  SELECT RAISE(ABORT,'EMAIL_MERGE_INCOMPLETE');
END;

-- Replacing the singleton must not bypass the UPDATE guard.
CREATE TRIGGER email_frozen_no_replace BEFORE INSERT ON email_runtime
WHEN EXISTS (SELECT 1 FROM email_runtime WHERE mode='frozen')
BEGIN
  SELECT RAISE(ABORT,'EMAIL_MERGE_INCOMPLETE');
END;
CREATE TRIGGER email_frozen_no_delete BEFORE DELETE ON email_runtime
WHEN OLD.mode='frozen'
BEGIN
  SELECT RAISE(ABORT,'EMAIL_MERGE_INCOMPLETE');
END;
