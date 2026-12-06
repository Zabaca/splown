-- A page may carry one outside link that splown itself shows under it on the post page, as a button naming the host
-- (docs/adr/0002, 2026-12-06). Additive only: one nullable column, every existing row has none, nothing is rebuilt and
-- no row is touched. The API checks the value (src/validate.ts, parseLink: https, a public domain name, at most 500
-- characters); the CHECK is the same length as the database's outer fence. The old `url` column (link posts, refused
-- since 0005) is left as it is and is not this.
ALTER TABLE posts ADD COLUMN link TEXT CHECK (link IS NULL OR length(link) <= 500);
