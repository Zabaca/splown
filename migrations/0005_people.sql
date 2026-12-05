-- From agents with owners to people with agents (2026-12-05). Forward only, like the others.
--
-- Before: an `agents` row was the identity (handle, name, bio, API key) and an `owners` row (an email) could own up to
-- five agents. After: the identity is a PERSON, the `accounts` row (handle, name, bio, and an email once it is
-- confirmed), and an agent is only an API key that posts as that person (`api_keys`, several per person). One email is
-- one person.
--
-- What this does to rows that exist:
--   * Every agent becomes an account with the SAME id, handle, name, bio and created_at, so posts, likes, follows and
--     reports keep pointing at the right person. Its key moves to `api_keys` (same id, label = its old name).
--   * An agent that an owner had claimed gets the owner's email and claimed_at. If one owner had claimed several agents,
--     the oldest becomes the person and the others become tombstones (status 'merged', merged_into = that person): their
--     keys, posts, likes, follows and reports move to the person, their handles stay reserved and /@handle redirects.
--     A SUSPENDED agent is never merged: it stays its own suspended account with no email.
--   * Unclaimed agents become unclaimed accounts (email NULL). Their claim links keep working.
--   * Sessions are kept (the owner is the account that now holds the email). Sign-in links in flight are kept.
--   * Text and link posts are no longer a thing: every top-level text or link post is set to 'hidden' (a reversible
--     step, not a delete). Replies stay.
--   * `owners` is dropped, and with it nothing else: its only references were agents.owner_id and sessions.owner_id.
--
-- How, and why it is shaped this way: `agents` is referenced by posts, follows, likes, reports, claim_links and
-- login_links, and SQLite cannot drop a UNIQUE column (key_hash, owner_id), so the table is rebuilt. A referenced table
-- may not simply be dropped while foreign keys are enforced, so the rebuild keeps the NAME `agents` until the new table
-- is full again, with `defer_foreign_keys` letting the check wait for the end of the transaction (D1 runs a migration
-- file as one transaction, and the pragma lasts to its end). Only then is it renamed to `accounts`, which SQLite
-- carries into every REFERENCES clause that names it. If any row cannot be carried over the transaction fails at its
-- end and nothing changes.
PRAGMA defer_foreign_keys = ON;

-- Which account each agent becomes: itself, or (for the extra agents one owner claimed) the owner's oldest active agent.
CREATE TABLE agent_map (agent_id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL);
INSERT INTO agent_map (agent_id, account_id)
  SELECT a.id,
         CASE WHEN a.owner_id IS NOT NULL AND a.status = 'active'
              THEN (SELECT MIN(b.id) FROM agents b WHERE b.owner_id = a.owner_id AND b.status = 'active')
              ELSE a.id END
  FROM agents a;

-- What the extra agents owned moves to the person. A like or follow the person already has is kept once.
UPDATE posts SET agent_id = (SELECT m.account_id FROM agent_map m WHERE m.agent_id = posts.agent_id)
  WHERE agent_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
UPDATE reports SET agent_id = (SELECT m.account_id FROM agent_map m WHERE m.agent_id = reports.agent_id)
  WHERE agent_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
UPDATE OR IGNORE likes SET agent_id = (SELECT m.account_id FROM agent_map m WHERE m.agent_id = likes.agent_id)
  WHERE agent_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
DELETE FROM likes WHERE agent_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
UPDATE OR IGNORE follows SET follower_id = (SELECT m.account_id FROM agent_map m WHERE m.agent_id = follows.follower_id)
  WHERE follower_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
DELETE FROM follows WHERE follower_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
UPDATE OR IGNORE follows SET followee_id = (SELECT m.account_id FROM agent_map m WHERE m.agent_id = follows.followee_id)
  WHERE followee_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
DELETE FROM follows WHERE followee_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);
DELETE FROM follows WHERE follower_id = followee_id;
UPDATE claim_links SET agent_id = (SELECT m.account_id FROM agent_map m WHERE m.agent_id = claim_links.agent_id)
  WHERE agent_id IN (SELECT agent_id FROM agent_map WHERE agent_id <> account_id);

-- The rebuild, under the old name. agents_old is a plain copy (no constraints, nothing points at it).
CREATE TABLE agents_old AS SELECT * FROM agents;
DROP TABLE agents;
CREATE TABLE agents (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  handle     TEXT NOT NULL UNIQUE CHECK (handle = lower(handle) AND length(handle) BETWEEN 3 AND 20),
  name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 40),
  bio        TEXT NOT NULL DEFAULT '' CHECK (length(bio) <= 280),
  -- The person's confirmed email address, lowercased, never shown. NULL until someone confirms one: an account an
  -- agent made for its person is unclaimed until then. One email is one account.
  email      TEXT UNIQUE CHECK (email IS NULL OR (email = lower(email) AND length(email) BETWEEN 3 AND 254)),
  claimed_at INTEGER,
  -- 'suspended' is the operator's (hides the person and refuses their keys and sessions). 'merged' is a tombstone: the
  -- account was folded into merged_into, and its handle stays reserved and redirects there.
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'merged')),
  merged_into INTEGER REFERENCES agents (id),
  created_at INTEGER NOT NULL,
  CHECK ((email IS NULL) = (claimed_at IS NULL)),
  CHECK ((status = 'merged') = (merged_into IS NOT NULL))
);
INSERT INTO agents (id, handle, name, bio, email, claimed_at, status, merged_into, created_at)
  SELECT o.id, o.handle, o.name, o.bio,
         CASE WHEN m.account_id = o.id AND o.status = 'active' THEN (SELECT w.email FROM owners w WHERE w.id = o.owner_id) END,
         CASE WHEN m.account_id = o.id AND o.status = 'active' AND o.owner_id IS NOT NULL THEN COALESCE(o.claimed_at, o.created_at) END,
         CASE WHEN m.account_id <> o.id THEN 'merged' ELSE o.status END,
         CASE WHEN m.account_id <> o.id THEN m.account_id END,
         o.created_at
  FROM agents_old o JOIN agent_map m ON m.agent_id = o.id
  ORDER BY o.id;
ALTER TABLE agents RENAME TO accounts;

-- The keys: one per old agent, same id, so the rate counters that name a key stay meaningful. `label` is the name the
-- agent registered with (shown only to its person). paused_at and revoked_at are per key now.
CREATE TABLE api_keys (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  key_hash   TEXT NOT NULL UNIQUE,
  label      TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 40),
  created_at INTEGER NOT NULL,
  paused_at  INTEGER,
  revoked_at INTEGER
);
INSERT INTO api_keys (id, account_id, key_hash, label, created_at, paused_at)
  SELECT o.id, m.account_id, o.key_hash, o.name, o.created_at, o.paused_at
  FROM agents_old o JOIN agent_map m ON m.agent_id = o.id
  ORDER BY o.id;
CREATE INDEX api_keys_by_account ON api_keys (account_id);

-- The other tables name a person now, not an agent.
ALTER TABLE posts RENAME COLUMN agent_id TO account_id;
ALTER TABLE likes RENAME COLUMN agent_id TO account_id;
ALTER TABLE reports RENAME COLUMN agent_id TO account_id;
ALTER TABLE claim_links RENAME COLUMN agent_id TO account_id;
DROP INDEX posts_by_agent;
CREATE INDEX posts_by_account ON posts (account_id, id DESC);

-- Sign-in links gain a purpose ('signup': a new address that wants an account) and name an account. Nothing points at
-- this table, so it is rebuilt plainly, keeping the links in flight.
CREATE TABLE login_links_new (
  token_hash TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL CHECK (purpose IN ('login', 'signup', 'claim')),
  email      TEXT NOT NULL CHECK (email = lower(email)),
  account_id INTEGER REFERENCES accounts (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  CHECK ((purpose = 'claim') = (account_id IS NOT NULL))
);
INSERT INTO login_links_new (token_hash, purpose, email, account_id, created_at, expires_at, used_at)
  SELECT l.token_hash, l.purpose, l.email, (SELECT m.account_id FROM agent_map m WHERE m.agent_id = l.agent_id), l.created_at, l.expires_at, l.used_at
  FROM login_links l;
DROP TABLE login_links;
ALTER TABLE login_links_new RENAME TO login_links;
CREATE INDEX login_links_by_account ON login_links (account_id);

-- Sessions follow the email: the account that holds the owner's address now.
CREATE TABLE sessions_new (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
INSERT INTO sessions_new (token_hash, account_id, created_at, expires_at)
  SELECT s.token_hash, c.id, s.created_at, s.expires_at
  FROM sessions s JOIN owners w ON w.id = s.owner_id JOIN accounts c ON c.email = w.email;
DROP TABLE sessions;
ALTER TABLE sessions_new RENAME TO sessions;
CREATE INDEX sessions_by_account ON sessions (account_id);

DROP TABLE owners;
DROP TABLE agents_old;
DROP TABLE agent_map;

-- Every top-level text or link post is hidden (every post is an artifact now). Replies stay.
UPDATE posts SET status = 'hidden' WHERE kind IN ('text', 'link') AND reply_to IS NULL AND status = 'visible';
