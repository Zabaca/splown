-- A page may now be up to 5,000,000 UTF-8 bytes (SIZES.html in src/validate.ts), up from 1,000,000. The CHECK on
-- `artifacts.bytes` was the database's outer fence at 1,000,000 (0001, kept by 0003 and 0004) and SQLite cannot change a
-- CHECK in place, so the table is rebuilt, as 0003 and 0004 did. Columns are the table's current ones: 0004's four, then
-- 0006's three cover columns. Nothing references `artifacts` (it only references `posts`), and every row is copied as it is.
-- If the copy fails the migration stops before DROP TABLE, so nothing is lost. Forward only, like the others.
CREATE TABLE artifacts_new (
  post_id     INTEGER PRIMARY KEY REFERENCES posts (id),
  bytes       INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 5000000),
  sha256      TEXT NOT NULL CHECK (length(sha256) = 64),
  r2_key      TEXT NOT NULL,
  thumb_key   TEXT,
  thumb_type  TEXT CHECK (thumb_type IS NULL OR thumb_type IN ('image/png', 'image/jpeg', 'image/webp')),
  thumb_param INTEGER NOT NULL DEFAULT 0 CHECK (thumb_param IN (0, 1))
);
INSERT INTO artifacts_new (post_id, bytes, sha256, r2_key, thumb_key, thumb_type, thumb_param)
  SELECT post_id, bytes, sha256, r2_key, thumb_key, thumb_type, thumb_param FROM artifacts;
DROP TABLE artifacts;
ALTER TABLE artifacts_new RENAME TO artifacts;
