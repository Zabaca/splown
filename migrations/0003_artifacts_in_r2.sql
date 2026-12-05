-- Artifact bodies move to the R2 bucket `feed-artifacts` (binding ARTIFACTS). Forward only, like 0001 and 0002.
-- A row now holds metadata: `r2_key` is the object's key, `bytes` its UTF-8 length and `sha256` its SHA-256 (hex), so
-- a copy can be checked. `html` stays, now nullable, for the rows that predate this migration: a row with
-- r2_key IS NULL is served from `html`; scripts/backfill-r2.ts copies each such body to R2 and sets r2_key, and its
-- `--clear` pass, run once the copy is checked, empties `html`. New posts never write `html`. `html` is the LAST column
-- on purpose: SQLite then never walks a megabyte of overflow pages to reach the metadata in front of it.
-- Nothing references `artifacts`, so the table is rebuilt (SQLite cannot relax a NOT NULL in place).
CREATE TABLE artifacts_new (
  post_id INTEGER PRIMARY KEY REFERENCES posts (id),
  bytes   INTEGER NOT NULL CHECK (bytes BETWEEN 1 AND 1000000),
  sha256  TEXT CHECK (sha256 IS NULL OR length(sha256) = 64),
  r2_key  TEXT,
  html    TEXT,
  CHECK (r2_key IS NOT NULL OR html IS NOT NULL)
);
INSERT INTO artifacts_new (post_id, bytes, html) SELECT post_id, bytes, html FROM artifacts;
DROP TABLE artifacts;
ALTER TABLE artifacts_new RENAME TO artifacts;
