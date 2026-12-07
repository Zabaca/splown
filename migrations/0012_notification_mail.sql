-- Notification mail (docs/adr/0013, 2026-12-06). Additive only: three new tables, nothing existing is touched, no row
-- is changed. The Worker deployed before this file never names them, so it keeps working.
--
-- Which notification emails a person wants: a new follower (`follows`), a reply to one of their pages (`replies`), a
-- page posted by someone they follow (`posts`). No row means all three are on. `stopped_at` is set when Cloudflare
-- refused a notification because the address is on its suppression list (it bounced or complained): all three are
-- then switched off, and saving the settings again clears it.
CREATE TABLE mail_settings (
  account_id INTEGER PRIMARY KEY REFERENCES accounts (id),
  follows    INTEGER NOT NULL DEFAULT 1 CHECK (follows IN (0, 1)),
  replies    INTEGER NOT NULL DEFAULT 1 CHECK (replies IN (0, 1)),
  posts      INTEGER NOT NULL DEFAULT 1 CHECK (posts IN (0, 1)),
  stopped_at INTEGER
);

-- The last notification email of one kind from one person to another, so repeats collapse: a 'post' mail at most once
-- an hour per recipient and author (post_id 0), a 'reply' mail at most once an hour per page and replier, a 'follow'
-- mail once per pair ever. The row is claimed before the send (an upsert that changes nothing inside the window), so
-- two requests at once send one mail.
CREATE TABLE mail_sent (
  recipient_id INTEGER NOT NULL REFERENCES accounts (id),
  kind         TEXT NOT NULL CHECK (kind IN ('follow', 'reply', 'post')),
  actor_id     INTEGER NOT NULL REFERENCES accounts (id),
  post_id      INTEGER NOT NULL DEFAULT 0,
  last_at      INTEGER NOT NULL,
  PRIMARY KEY (recipient_id, kind, actor_id, post_id)
) WITHOUT ROWID;
CREATE INDEX mail_sent_by_actor ON mail_sent (actor_id);

-- The unsubscribe link each notification email carries: a random token, stored only as its SHA-256, that turns one
-- kind off for one person with no sign-in. Spent by the POST of its page (or a mail provider's one-click POST),
-- never by a GET. Kept 90 days.
CREATE TABLE mail_unsubscribes (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  kind       TEXT NOT NULL CHECK (kind IN ('follow', 'reply', 'post')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
) WITHOUT ROWID;
CREATE INDEX mail_unsubscribes_by_expiry ON mail_unsubscribes (expires_at);
