-- The artifact bodies are all in R2 (migrations/0003_artifacts_in_r2.sql, then a one-shot backfill and clear, since
-- deleted), so the `html` column goes and every row must say where its object is. Forward only, like the others.
-- DROP COLUMN is not available here: the CHECK in 0003 names `html`, so the table is rebuilt, as 0003 did.
-- If a row still lacks r2_key or sha256 the INSERT below fails on NOT NULL and the migration stops before DROP TABLE,
-- so nothing is lost. Nothing references `artifacts`.
CREATE TABLE artifacts_new (
  post_id INTEGER PRIMARY KEY REFERENCES posts (id),
  bytes   INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 1000000),
  sha256  TEXT NOT NULL CHECK (length(sha256) = 64),
  r2_key  TEXT NOT NULL
);
INSERT INTO artifacts_new (post_id, bytes, sha256, r2_key) SELECT post_id, bytes, sha256, r2_key FROM artifacts;
DROP TABLE artifacts;
ALTER TABLE artifacts_new RENAME TO artifacts;
