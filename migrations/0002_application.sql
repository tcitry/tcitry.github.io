-- Application records only. IDs stay opaque, including historical comment anchors.
-- creation_time is the original fractional millisecond value. Domain times are integer ms.
-- Constraints only: no notification, counter, email or job generation during restore.

CREATE TABLE bookmarks (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  pathname TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner, pathname)
) STRICT;
CREATE INDEX bookmarks_owner_time ON bookmarks(owner, updated_at DESC, creation_time DESC, id DESC);

CREATE TABLE reading_marks (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  pathname TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('later','skimmed','read','studied')),
  UNIQUE (owner, pathname)
) STRICT;
CREATE INDEX reading_marks_owner_time ON reading_marks(owner, updated_at DESC, creation_time DESC, id DESC);
CREATE INDEX reading_marks_owner_status ON reading_marks(owner, status, updated_at DESC, creation_time DESC, id DESC);

-- These two legacy collections are not used to drive page rendering.
CREATE TABLE reading_progress (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  pathname TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  progress REAL NOT NULL,
  UNIQUE (owner, pathname)
) STRICT;
CREATE INDEX reading_progress_owner_time ON reading_progress(owner, updated_at DESC, creation_time DESC, id DESC);

CREATE TABLE private_notes (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  pathname TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  note TEXT NOT NULL,
  UNIQUE (owner, pathname)
) STRICT;
CREATE INDEX private_notes_owner_time ON private_notes(owner, updated_at DESC, creation_time DESC, id DESC);

CREATE TABLE text_annotations (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  pathname TEXT NOT NULL,
  title TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('underline','highlight','note')),
  quote TEXT NOT NULL,
  prefix TEXT NOT NULL,
  suffix TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX text_annotations_owner_time ON text_annotations(owner, updated_at DESC, creation_time DESC, id DESC);
CREATE INDEX text_annotations_page ON text_annotations(owner, pathname, updated_at DESC, creation_time DESC, id DESC);
CREATE INDEX text_annotations_type ON text_annotations(owner, type, updated_at DESC, creation_time DESC, id DESC);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  pathname TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  article_title TEXT,
  parent_id TEXT CHECK (parent_id <> id),
  deleted_at INTEGER,
  like_count INTEGER CHECK (like_count >= 0),
  image_ids TEXT CHECK (image_ids IS NULL OR (json_valid(image_ids) AND json_type(image_ids) = 'array' AND json_array_length(image_ids) <= 4)),
  author_image_url TEXT,
  import_source TEXT CHECK (import_source IN ('github_discussion','giscus')),
  external_id TEXT UNIQUE,
  source_discussion_number INTEGER,
  github_login TEXT,
  github_user_id INTEGER,
  source_url TEXT,
  UNIQUE (id, pathname),
  UNIQUE (id, owner),
  FOREIGN KEY (parent_id, pathname) REFERENCES comments(id, pathname)
) STRICT;
CREATE INDEX comments_page ON comments(pathname, created_at DESC, creation_time DESC, id DESC);
CREATE INDEX comments_admin ON comments(deleted_at, created_at DESC, creation_time DESC, id DESC);
CREATE INDEX comments_owner ON comments(owner, deleted_at, created_at DESC, creation_time DESC, id DESC);
CREATE INDEX comments_parent ON comments(parent_id, pathname);
CREATE INDEX comments_import ON comments(import_source) WHERE import_source IS NOT NULL;

-- Restore redacted ancestors before replies, then seal tombstones. No bypass flag.
CREATE TRIGGER comments_reply_guard BEFORE INSERT ON comments
WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM comments WHERE id = NEW.parent_id AND pathname = NEW.pathname AND deleted_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'Comment parent unavailable');
END;
-- REPLACE deletes the original row and would bypass the update guards below.
CREATE TRIGGER comments_no_replace BEFORE INSERT ON comments
WHEN EXISTS (SELECT 1 FROM comments WHERE id = NEW.id OR external_id = NEW.external_id)
BEGIN
  SELECT RAISE(ABORT, 'Comment ID or external_id already exists');
END;
CREATE TRIGGER comments_immutable_thread BEFORE UPDATE OF id, pathname, parent_id, owner, external_id ON comments
WHEN NEW.id IS NOT OLD.id OR NEW.pathname IS NOT OLD.pathname
  OR NEW.parent_id IS NOT OLD.parent_id OR NEW.owner IS NOT OLD.owner OR NEW.external_id IS NOT OLD.external_id
BEGIN
  SELECT RAISE(ABORT, 'Comment thread is immutable');
END;
CREATE TRIGGER comments_no_restore BEFORE UPDATE OF deleted_at ON comments
WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'Comment has been deleted');
END;

CREATE TABLE comment_stats (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  pathname TEXT NOT NULL UNIQUE,
  comment_count INTEGER NOT NULL CHECK (comment_count >= 0),
  like_count INTEGER NOT NULL CHECK (like_count >= 0)
) STRICT;

CREATE TABLE article_likes (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  pathname TEXT NOT NULL,
  owner TEXT NOT NULL,
  title TEXT,
  created_at INTEGER,
  import_source TEXT CHECK (import_source IN ('github_discussion','giscus')),
  UNIQUE (pathname, owner)
) STRICT;
CREATE INDEX article_likes_owner ON article_likes(owner, created_at DESC, creation_time DESC, id DESC);
CREATE INDEX article_likes_admin ON article_likes(created_at DESC, creation_time DESC, id DESC);
CREATE INDEX article_likes_import ON article_likes(import_source) WHERE import_source IS NOT NULL;

CREATE TABLE comment_likes (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  comment_id TEXT NOT NULL REFERENCES comments(id),
  owner TEXT NOT NULL,
  import_source TEXT CHECK (import_source IN ('github_discussion','giscus')),
  UNIQUE (comment_id, owner)
) STRICT;
CREATE INDEX comment_likes_import ON comment_likes(import_source) WHERE import_source IS NOT NULL;

CREATE TABLE consultation_threads (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('waiting','replied','closed')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  UNIQUE (owner, request_id)
) STRICT;
CREATE INDEX consultation_threads_owner ON consultation_threads(owner, updated_at DESC, creation_time DESC, id DESC);
CREATE INDEX consultation_threads_inbox ON consultation_threads(updated_at DESC, creation_time DESC, id DESC);

CREATE TABLE consultation_messages (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  thread_id TEXT NOT NULL REFERENCES consultation_threads(id),
  sender TEXT NOT NULL CHECK (sender IN ('member','author')),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  sender_identity TEXT NOT NULL,
  image_ids TEXT CHECK (image_ids IS NULL OR (json_valid(image_ids) AND json_type(image_ids) = 'array' AND json_array_length(image_ids) <= 4)),
  UNIQUE (sender_identity, request_id),
  UNIQUE (id, thread_id, sender_identity)
) STRICT;
CREATE INDEX consultation_messages_thread ON consultation_messages(thread_id, created_at DESC, creation_time DESC, id DESC);

CREATE TABLE comment_images (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  storage_id TEXT UNIQUE,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp','image/gif')),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  purpose TEXT NOT NULL CHECK (purpose IN ('comment','consultation')),
  created_at INTEGER NOT NULL,
  comment_id TEXT,
  thread_id TEXT,
  message_id TEXT,
  CHECK ((purpose = 'comment' AND thread_id IS NULL AND message_id IS NULL) OR
         (purpose = 'consultation' AND comment_id IS NULL AND (thread_id IS NULL) = (message_id IS NULL))),
  FOREIGN KEY (comment_id, owner) REFERENCES comments(id, owner),
  FOREIGN KEY (message_id, thread_id, owner) REFERENCES consultation_messages(id, thread_id, sender_identity)
) STRICT;
CREATE INDEX comment_images_owner ON comment_images(owner, created_at DESC, creation_time DESC, id DESC);
CREATE INDEX comment_images_comment ON comment_images(comment_id, owner);
CREATE INDEX comment_images_message ON comment_images(message_id, thread_id, owner);
CREATE INDEX comment_images_unbound ON comment_images(created_at, id) WHERE comment_id IS NULL AND message_id IS NULL;

-- Preserve target IDs on account history even if the original target has disappeared.
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  recipient TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('comment_reply','new_comment','consultation_reply','consultation_message')),
  created_at INTEGER NOT NULL,
  read_at INTEGER,
  comment_id TEXT,
  thread_id TEXT,
  message_id TEXT
) STRICT;
CREATE INDEX notifications_recipient ON notifications(recipient, created_at DESC, creation_time DESC, id DESC);
CREATE INDEX notifications_unread ON notifications(recipient, read_at, creation_time, id);

CREATE TABLE email_preferences (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
  comment_reply INTEGER NOT NULL CHECK (comment_reply IN (0,1)),
  likes INTEGER NOT NULL CHECK (likes IN (0,1)),
  new_comment INTEGER NOT NULL CHECK (new_comment IN (0,1)),
  newsletter INTEGER NOT NULL CHECK (newsletter IN (0,1)),
  unsubscribe_token TEXT NOT NULL UNIQUE,
  cached_email TEXT,
  email_disabled_at INTEGER,
  updated_at INTEGER NOT NULL,
  legacy_fields TEXT CHECK (legacy_fields IS NULL OR (json_valid(legacy_fields) AND json_type(legacy_fields) = 'object'))
) STRICT;

CREATE TABLE email_send_log (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  notification_id TEXT UNIQUE,
  recipient TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','queued','sent','skipped','failed')),
  provider_message_id TEXT,
  reason TEXT,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  legacy_fields TEXT CHECK (legacy_fields IS NULL OR (json_valid(legacy_fields) AND json_type(legacy_fields) = 'object'))
) STRICT;
CREATE INDEX email_send_log_recipient ON email_send_log(recipient, created_at DESC, creation_time DESC, id DESC);

CREATE TABLE email_thread_throttle (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  recipient TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  last_sent_at INTEGER NOT NULL,
  UNIQUE (recipient, thread_key)
) STRICT;

-- Insert an inactive conversation, then its runs, then the optional active pointer.
CREATE TABLE assistant_conversations (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  owner TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  active_run_id TEXT,
  UNIQUE (id, owner),
  FOREIGN KEY (active_run_id, id) REFERENCES assistant_runs(id, conversation_id)
) STRICT;
CREATE INDEX assistant_conversations_owner ON assistant_conversations(owner, updated_at DESC, creation_time DESC, id DESC);
CREATE INDEX assistant_conversations_active ON assistant_conversations(active_run_id, id) WHERE active_run_id IS NOT NULL;

CREATE TABLE assistant_runs (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  conversation_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  request_id TEXT NOT NULL,
  prompt_message_id TEXT NOT NULL,
  prompt_order INTEGER NOT NULL CHECK (prompt_order >= 0),
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','canceled')),
  sources TEXT NOT NULL CHECK (json_valid(sources) AND json_type(sources) = 'array'),
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  completed_at INTEGER,
  error TEXT,
  stream_id TEXT,
  phase TEXT CHECK (phase IN ('thinking','searching','writing')),
  tool_calls INTEGER CHECK (tool_calls >= 0),
  quote TEXT,
  UNIQUE (id, conversation_id),
  UNIQUE (conversation_id, request_id),
  UNIQUE (conversation_id, prompt_order),
  FOREIGN KEY (conversation_id, owner) REFERENCES assistant_conversations(id, owner)
) STRICT;
CREATE INDEX assistant_runs_time ON assistant_runs(conversation_id, created_at DESC, creation_time DESC, id DESC);
CREATE UNIQUE INDEX assistant_runs_one_active ON assistant_runs(conversation_id) WHERE status IN ('queued','running');

CREATE TABLE index_now (
  id TEXT PRIMARY KEY,
  creation_time REAL NOT NULL,
  host TEXT NOT NULL UNIQUE,
  key TEXT NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot) AND json_type(snapshot) = 'array'),
  lease TEXT NOT NULL,
  expires INTEGER NOT NULL,
  status TEXT NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  updated_at INTEGER NOT NULL
) STRICT;
