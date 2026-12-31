-- Allow social_runtime to run in preview and production stages while
-- keeping offline restores and rehearsals inert until explicitly activated.
DROP TRIGGER social_comment_created;
DROP TRIGGER social_comment_changed;
DROP TRIGGER social_article_liked;
DROP TRIGGER social_article_unliked;
DROP TRIGGER social_thread_created;
DROP TRIGGER social_thread_updated;
DROP TRIGGER social_notification_created;
DROP TRIGGER social_notification_read;

CREATE TABLE social_runtime_next (
  id INTEGER PRIMARY KEY CHECK (id=1),
  mode TEXT NOT NULL CHECK (mode IN ('isolated-v1','preview','production'))
) STRICT;
INSERT INTO social_runtime_next (id, mode) SELECT id, mode FROM social_runtime;
DROP TABLE social_runtime;
ALTER TABLE social_runtime_next RENAME TO social_runtime;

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
