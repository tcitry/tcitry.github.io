-- An imported conversation exists in the application snapshot before its
-- Durable Object has been reconstructed. Only a verified import (or a new
-- conversation transaction) adds the directory row that makes it reachable.
CREATE TABLE chat_directory (
  conversation_id TEXT PRIMARY KEY REFERENCES assistant_conversations(id),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  manifest TEXT CHECK (length(manifest)>0),
  deleted_at INTEGER CHECK (deleted_at >= 0),
  purge_attempt INTEGER NOT NULL DEFAULT 0 CHECK (purge_attempt >= 0),
  purged_at INTEGER CHECK (purged_at >= 0),
  CHECK (deleted_at IS NOT NULL OR (purged_at IS NULL AND purge_attempt=0))
) STRICT;
CREATE INDEX chat_directory_pending ON chat_directory(purge_attempt,deleted_at,conversation_id)
  WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

-- Preserve the original identity of every activated conversation. Neither a
-- replayed import nor a delayed title update may undo an acknowledged delete.
CREATE TRIGGER chat_directory_insert BEFORE INSERT ON chat_directory
WHEN NEW.deleted_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM chat_directory WHERE conversation_id=NEW.conversation_id)
  OR NOT EXISTS (SELECT 1 FROM assistant_conversations
    WHERE id=NEW.conversation_id AND active_run_id IS NULL)
  OR EXISTS (SELECT 1 FROM assistant_runs
    WHERE conversation_id=NEW.conversation_id AND status IN ('queued','running'))
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_directory_guard BEFORE UPDATE ON chat_directory
WHEN NEW.conversation_id<>OLD.conversation_id
  OR NEW.manifest IS NOT OLD.manifest OR NEW.version<OLD.version
  OR OLD.purged_at IS NOT NULL OR NEW.purge_attempt<OLD.purge_attempt
  OR (OLD.deleted_at IS NULL AND (NEW.purged_at IS NOT NULL OR NEW.purge_attempt<>0))
  OR (OLD.deleted_at IS NOT NULL AND
    (NEW.deleted_at IS NOT OLD.deleted_at OR NEW.version<>OLD.version))
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
-- Revocation, removal of imported content and durable cleanup intent commit
-- as one statement. Retain only the binding needed to retry the private RPC.
CREATE TRIGGER chat_directory_erase AFTER UPDATE OF deleted_at ON chat_directory
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  UPDATE assistant_conversations SET title='',active_run_id=NULL WHERE id=NEW.conversation_id;
  DELETE FROM assistant_runs WHERE conversation_id=NEW.conversation_id;
END;
CREATE TRIGGER chat_title_guard BEFORE UPDATE OF title,active_run_id ON assistant_conversations
WHEN (NEW.title<>'' OR NEW.active_run_id IS NOT NULL) AND EXISTS
  (SELECT 1 FROM chat_directory WHERE conversation_id=OLD.id AND deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_run_insert BEFORE INSERT ON assistant_runs
WHEN EXISTS (SELECT 1 FROM chat_directory WHERE conversation_id=NEW.conversation_id AND deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_run_update BEFORE UPDATE OF conversation_id ON assistant_runs
WHEN EXISTS (SELECT 1 FROM chat_directory WHERE conversation_id=NEW.conversation_id AND deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_directory_keep BEFORE DELETE ON chat_directory
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_binding_update BEFORE UPDATE OF id,owner,thread_id ON assistant_conversations
WHEN (NEW.id<>OLD.id OR NEW.owner<>OLD.owner OR NEW.thread_id<>OLD.thread_id)
  AND EXISTS (SELECT 1 FROM chat_directory WHERE conversation_id=OLD.id)
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_binding_replace BEFORE INSERT ON assistant_conversations
WHEN EXISTS (SELECT 1 FROM chat_directory WHERE conversation_id=NEW.id)
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
