-- Stable operation receipts survive deletion of the resource they originally created.
-- Do not store a second copy of the request or any raw credentials here.
CREATE TABLE operation_receipts (
  owner TEXT NOT NULL CHECK(length(owner) > 0),
  action TEXT NOT NULL CHECK(length(action) > 0),
  request_id TEXT NOT NULL CHECK(length(request_id) > 0),
  fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  result_id TEXT NOT NULL CHECK(length(result_id) > 0),
  created_at INTEGER NOT NULL CHECK(created_at >= 0),
  PRIMARY KEY (owner, action, request_id)
) STRICT;

CREATE TRIGGER operation_receipt_replay BEFORE INSERT ON operation_receipts
WHEN EXISTS (SELECT 1 FROM operation_receipts
  WHERE owner = NEW.owner AND action = NEW.action AND request_id = NEW.request_id)
BEGIN
  SELECT RAISE(ABORT, 'OPERATION_REPLAY');
END;
CREATE TRIGGER operation_receipt_immutable BEFORE UPDATE ON operation_receipts
BEGIN
  SELECT RAISE(ABORT, 'OPERATION_IMMUTABLE');
END;
