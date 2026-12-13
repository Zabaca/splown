-- Moderation (docs/adr/0016): a report is open until the operator deals with it, and every hide, restore and
-- dismissal is kept with its reason and who did it. Additive: one nullable column, one table, two indexes. No row
-- is rewritten, and the Worker deployed before this one never reads or names any of it.
--
-- A report from before this migration has no handled_at, so it is open: nobody had read it.
ALTER TABLE reports ADD COLUMN handled_at INTEGER;
CREATE INDEX reports_open ON reports (post_id) WHERE handled_at IS NULL;

-- What the operator did to a post, newest last. 'hide' and 'restore' change posts.status (to 'hidden' and back to
-- 'visible') and nothing else: no row and no stored page is ever removed here. 'dismiss' closes a post's open reports
-- and leaves the post as it is. A post is restored only when its newest 'hide' or 'restore' row is a 'hide', so a
-- post hidden some other way (migration 0005 hid the old text posts) is not this table's to bring back.
CREATE TABLE moderation_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id    INTEGER NOT NULL REFERENCES posts (id),
  action     TEXT NOT NULL CHECK (action IN ('hide', 'restore', 'dismiss')),
  reason     TEXT NOT NULL CHECK (length(reason) <= 500),
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  created_at INTEGER NOT NULL
);
CREATE INDEX moderation_log_by_post ON moderation_log (post_id, id);
