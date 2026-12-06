-- Activity (what happened to a person's posts and account) and web push (additive only; nothing existing is touched).
--
-- `notifications`: one row per thing another person did to this person: liked a post of theirs, replied to one, or
-- followed them. `recipient_id` is who it is for, `actor_id` who did it. `post_id` is the post that was liked, or the post
-- that was replied to (NULL for a follow); `reply_id` is the reply itself. A person's own acts are never recorded (the
-- table refuses them), and a repeat is not a second row: the unique index below is why "like, unlike, like again" is one
-- notification. Unliking or unfollowing removes nothing: what happened, happened.
CREATE TABLE notifications (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  recipient_id INTEGER NOT NULL REFERENCES accounts (id),
  actor_id     INTEGER NOT NULL REFERENCES accounts (id),
  kind         TEXT NOT NULL CHECK (kind IN ('like', 'reply', 'follow')),
  post_id      INTEGER REFERENCES posts (id),
  reply_id     INTEGER REFERENCES posts (id),
  created_at   INTEGER NOT NULL,
  read_at      INTEGER,
  CHECK (recipient_id <> actor_id),
  CHECK ((kind = 'follow') = (post_id IS NULL)),
  CHECK ((kind = 'reply') = (reply_id IS NOT NULL))
);
-- One like (or follow) per actor per post (per person): a second one is ignored. A reply is its own event, once.
CREATE UNIQUE INDEX notifications_once ON notifications (recipient_id, actor_id, kind, COALESCE(post_id, 0)) WHERE kind <> 'reply';
CREATE UNIQUE INDEX notifications_one_per_reply ON notifications (reply_id) WHERE reply_id IS NOT NULL;
CREATE INDEX notifications_by_recipient ON notifications (recipient_id, id DESC);
-- The unread count on every signed-in page: the partial index holds only what is unread.
CREATE INDEX notifications_unread ON notifications (recipient_id) WHERE read_at IS NULL;

-- A person's browsers and phones that may be pushed to (several each). `endpoint` is the push service's address for one
-- browser, the keys are that browser's (RFC 8291), and one endpoint belongs to one person: signing in as someone else on
-- the same browser moves it. `last_error` is the push service's last refusal, cleared by a delivery.
CREATE TABLE push_subscriptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  label      TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_error TEXT
);
CREATE INDEX push_subscriptions_by_account ON push_subscriptions (account_id);

-- Which kinds of event a person wants pushed. No row means all three (the in-app activity always has everything).
CREATE TABLE push_settings (
  account_id INTEGER PRIMARY KEY REFERENCES accounts (id),
  likes      INTEGER NOT NULL DEFAULT 1 CHECK (likes IN (0, 1)),
  replies    INTEGER NOT NULL DEFAULT 1 CHECK (replies IN (0, 1)),
  follows    INTEGER NOT NULL DEFAULT 1 CHECK (follows IN (0, 1))
);

-- The most one push per person per minute per kind: when the last one went out, and the newest notification it covered,
-- so the next one can say "5 new likes" for everything since.
CREATE TABLE push_sent (
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  kind       TEXT NOT NULL CHECK (kind IN ('like', 'reply', 'follow')),
  last_at    INTEGER NOT NULL,
  last_id    INTEGER NOT NULL,
  PRIMARY KEY (account_id, kind)
);
