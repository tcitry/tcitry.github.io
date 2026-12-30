-- An imported conversation exists in the application snapshot before its
-- Durable Object has been reconstructed. Only a verified import (or a new
-- conversation transaction) adds the directory row that makes it reachable.
CREATE TABLE chat_directory (
  conversation_id TEXT PRIMARY KEY REFERENCES assistant_conversations(id),
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  manifest TEXT CHECK (length(manifest)>0),
  deleted_at INTEGER CHECK (deleted_at >= 0)
) STRICT;

-- Preserve the original identity of every activated conversation. Neither a
-- replayed import nor a delayed title update may undo an acknowledged delete.
CREATE TRIGGER chat_directory_insert BEFORE INSERT ON chat_directory
WHEN EXISTS (SELECT 1 FROM chat_directory WHERE conversation_id=NEW.conversation_id)
  OR NOT EXISTS (SELECT 1 FROM assistant_conversations
    WHERE id=NEW.conversation_id AND active_run_id IS NULL)
  OR EXISTS (SELECT 1 FROM assistant_runs
    WHERE conversation_id=NEW.conversation_id AND status IN ('queued','running'))
BEGIN
  SELECT RAISE(ABORT,'CHAT_DIRECTORY_CONFLICT');
END;
CREATE TRIGGER chat_directory_guard BEFORE UPDATE ON chat_directory
WHEN OLD.deleted_at IS NOT NULL OR NEW.conversation_id<>OLD.conversation_id
  OR NEW.manifest IS NOT OLD.manifest OR NEW.version<OLD.version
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
