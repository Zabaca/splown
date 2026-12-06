-- The ranked Home feed and what splown records about reading (docs/adr/0012, 2026-12-06). Additive only: one nullable
-- column on posts, two indexes and three new tables. No table is rebuilt and no row is deleted. The Worker deployed
-- before this file keeps working: it never names the column or the tables, and a page it inserts has no standing,
-- which Home reads as the page's posting hour until the next like, reply or cover change computes it.
--
-- `standing` is a page's place on Home in hours: the hour it was posted (created_at / 3600000) plus lifts for likes,
-- replies, a cover, being a person's first page and, past 50 showings, how often it is opened (src/ranking.ts). It
-- is always recomputed from the live rows, never incremented (src/standing.ts, refreshStanding).
ALTER TABLE posts ADD COLUMN standing REAL;

-- Fill the pages that exist. The lift for likes and replies is 12 hours per doubling of (likes + 2 * replies + 1 for
-- a cover), counting only other people who have confirmed an address; the values are 12 * log2(1 + points), written
-- out because SQLite's math functions are not relied on. Past 15 points the table stops, and the page's next like or
-- reply computes the exact value. A person's first page gets 12 more hours.
WITH lifts (points, hours) AS (
  VALUES (0, 0.0), (1, 12.0), (2, 19.02), (3, 24.0), (4, 27.863), (5, 31.02), (6, 33.688), (7, 36.0), (8, 38.039),
         (9, 39.863), (10, 41.513), (11, 43.02), (12, 44.405), (13, 45.688), (14, 46.883), (15, 48.0)
)
UPDATE posts SET standing = round(
    created_at / 3600000.0
    + (SELECT hours FROM lifts WHERE points = MIN(15,
        (SELECT COUNT(*) FROM likes l JOIN accounts x ON x.id = l.account_id
          WHERE l.post_id = posts.id AND l.account_id <> posts.account_id AND x.email IS NOT NULL AND x.status = 'active')
        + 2 * (SELECT COUNT(*) FROM posts r JOIN accounts x ON x.id = r.account_id
          WHERE r.reply_to = posts.id AND r.status = 'visible' AND r.account_id <> posts.account_id AND x.email IS NOT NULL AND x.status = 'active')
        + COALESCE((SELECT art.thumb_key IS NOT NULL OR art.thumb_param = 1 FROM artifacts art WHERE art.post_id = posts.id), 0)))
    + CASE WHEN EXISTS (SELECT 1 FROM posts f WHERE f.account_id = posts.account_id AND f.id < posts.id AND f.reply_to IS NULL AND f.kind = 'artifact') THEN 0.0 ELSE 12.0 END,
    3)
  WHERE reply_to IS NULL AND kind = 'artifact';

-- Home's one index walk: the visible pages, highest standing first. The expression is the one the query orders by.
CREATE INDEX posts_by_standing ON posts (COALESCE(standing, created_at / 3600000.0) DESC, account_id)
  WHERE reply_to IS NULL AND kind = 'artifact' AND status = 'visible';

-- "What did this person like lately", and "what did the people I follow like this week", as bounded reads.
CREATE INDEX likes_by_account_time ON likes (account_id, created_at DESC);

-- How often each page was put on a Home screen and how often it was opened from one, by anyone but its author.
-- Counted for everyone together; a visitor adds to these and to nothing else.
CREATE TABLE post_totals (
  post_id INTEGER PRIMARY KEY REFERENCES posts (id),
  shown   INTEGER NOT NULL DEFAULT 0,
  opened  INTEGER NOT NULL DEFAULT 0
);

-- The reading record: one row per signed-in person and page, saying how often Home showed them the page, whether
-- they opened it, and when the row was last touched. Private to the person; rows untouched for 90 days are removed
-- when that person next loads Home, and all of them when they clear the record on /me.
CREATE TABLE reading (
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  post_id    INTEGER NOT NULL REFERENCES posts (id),
  shown      INTEGER NOT NULL DEFAULT 0,
  opened_at  INTEGER,
  touched_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, post_id)
) WITHOUT ROWID;

-- Daily totals with no record of who: feed views and opens, by day (UTC, YYYY-MM-DD) and name.
CREATE TABLE daily_totals (
  day   TEXT NOT NULL,
  name  TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, name)
) WITHOUT ROWID;
