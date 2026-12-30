-- No row is seeded. Offline restores, imports and rehearsals cannot publish.
CREATE TABLE social_runtime (
  id INTEGER PRIMARY KEY CHECK (id=1),
  mode TEXT NOT NULL CHECK (mode='isolated-v1')
) STRICT;

-- Coalesce invalidations. The private routing key never appears on the wire.
-- A token makes acknowledgement conditional on the exact version delivered.
CREATE TABLE social_pending (
  scope TEXT NOT NULL CHECK (scope IN ('account','article','admin')),
  target TEXT NOT NULL,
  token TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  due INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope,target)
) STRICT;
CREATE INDEX social_due ON social_pending(due,scope,target);
CREATE INDEX notification_comment ON notifications(comment_id,recipient) WHERE comment_id IS NOT NULL;

-- Only maintenance commands insert these records, never ordinary restoration.
CREATE TABLE social_import_batches (
  batch TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('github_discussion','giscus')),
  operation TEXT NOT NULL CHECK (operation IN ('comments','reactions')),
  manifest TEXT NOT NULL CHECK (json_valid(manifest)),
  rolled_back INTEGER NOT NULL DEFAULT 0 CHECK (rolled_back IN (0,1))
) STRICT;

CREATE TRIGGER social_comment_created AFTER INSERT ON comments
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.owner),('admin',''),('article',NEW.pathname)
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_comment_changed AFTER UPDATE OF deleted_at,like_count,author_image_url ON comments
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.owner),('admin',''),('article',NEW.pathname)
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
  INSERT INTO social_pending(scope,target)
    SELECT 'account',recipient FROM notifications WHERE comment_id=NEW.id AND NEW.deleted_at IS NOT OLD.deleted_at
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_article_liked AFTER INSERT ON article_likes
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.owner),('admin',''),('article',NEW.pathname)
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_article_unliked AFTER DELETE ON article_likes
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',OLD.owner),('admin',''),('article',OLD.pathname)
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_thread_created AFTER INSERT ON consultation_threads
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.owner),('admin','')
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_thread_updated AFTER UPDATE OF updated_at,status ON consultation_threads
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.owner),('admin','')
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_notification_created AFTER INSERT ON notifications
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.recipient)
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;

CREATE TRIGGER social_notification_read AFTER UPDATE OF read_at ON notifications
WHEN EXISTS (SELECT 1 FROM social_runtime WHERE id=1)
BEGIN
  INSERT INTO social_pending(scope,target) VALUES ('account',NEW.recipient)
    ON CONFLICT(scope,target) DO UPDATE SET token=excluded.token,due=0;
END;
