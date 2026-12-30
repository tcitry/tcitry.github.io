-- Historical files are indexed by namespace. Shared and unclaimed objects
-- remain here permanently, outside the upload collector's key space.
CREATE TABLE attachment_sources (
  source_group TEXT NOT NULL CHECK (source_group IN ('root','agent','rateLimiter')),
  storage_id TEXT NOT NULL CHECK (length(storage_id)>0),
  object_key TEXT NOT NULL UNIQUE CHECK (object_key GLOB 'snapshot/*'),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK (size>=0),
  content_type TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image','agent','shared','orphan')),
  references_count INTEGER NOT NULL CHECK (references_count>=0),
  PRIMARY KEY (source_group, storage_id)
) STRICT;

-- Only new uploads use this ledger. A failed attempt never reuses its object
-- key. Keep a tombstone so a delayed write cannot republish a discarded file.
CREATE TABLE attachment_uploads (
  id TEXT PRIMARY KEY CHECK (length(id)>0),
  owner TEXT NOT NULL CHECK (length(owner)>0),
  purpose TEXT NOT NULL CHECK (purpose IN ('comment','consultation')),
  request_id TEXT NOT NULL CHECK (length(request_id)>0),
  object_key TEXT NOT NULL UNIQUE CHECK (object_key='uploads/' || id),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 5242880),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp','image/gif')),
  created_at INTEGER NOT NULL CHECK (created_at>=0),
  -- Retry priority for failures and one final sweep for delayed R2 writes.
  cleanup_at INTEGER CHECK (cleanup_at>=0),
  state TEXT NOT NULL CHECK (state IN ('staging','ready','retired','purging','removed','aborting','aborted'))
) STRICT;
CREATE UNIQUE INDEX attachment_request ON attachment_uploads(owner,request_id) WHERE state<>'aborted';
CREATE INDEX attachment_expiry ON attachment_uploads(state,created_at,id);
