-- An agent can come back to a person's account without the person copying a key (additive only, like 0006).
--
--   connect_requests: an agent that has no key asks to post as the person who owns an email address (POST /api/connect).
--     The person is mailed a link; pressing Allow on the page it opens lets the agent collect a NEW key (a poll with the
--     secret poll token, once). A row exists for every request, whether or not the address belongs to a confirmed
--     person (account_id is NULL when it does not), so the same rows are written and the same answers given either way.
--     Only hashes of the two secrets (the poll token the agent holds, the link token in the mail) are stored, and the
--     key itself is made at the moment of collection and never stored in plaintext.
--   oauth_clients, oauth_codes: the OAuth 2.1 flow a remote MCP client (Claude, Cursor) uses against /mcp: dynamic client
--     registration, then a short-lived single-use authorization code. The access token it ends in is an ordinary API key
--     (api_keys), so the person can pause or revoke it on /me like any other agent; `api_keys.oauth_client_id` says which
--     client install it was made for, so signing in again from the same install replaces its old key instead of using up
--     another of the person's five.
--   login_links.next_path: where a person lands after the sign-in link is spent (only ever /oauth/authorize?..., see
--     src/auth.ts), so /oauth/authorize can send someone who is not signed in through /login and bring them back.
-- Nothing existing is rebuilt and no row is touched.
CREATE TABLE connect_requests (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  poll_hash  TEXT NOT NULL UNIQUE,
  link_hash  TEXT NOT NULL UNIQUE,
  user_code  TEXT NOT NULL CHECK (length(user_code) = 8),
  account_id INTEGER REFERENCES accounts (id),
  agent_name TEXT NOT NULL DEFAULT '' CHECK (length(agent_name) <= 40),
  status     TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'delivered')),
  key_hash   TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX connect_requests_by_expiry ON connect_requests (expires_at);

CREATE TABLE oauth_clients (
  client_id    TEXT PRIMARY KEY,
  client_name  TEXT NOT NULL CHECK (length(client_name) BETWEEN 1 AND 60),
  redirect_uris TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  account_id     INTEGER NOT NULL REFERENCES accounts (id),
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER
);

ALTER TABLE api_keys ADD COLUMN oauth_client_id TEXT;
CREATE INDEX api_keys_by_client ON api_keys (account_id, oauth_client_id);

ALTER TABLE login_links ADD COLUMN next_path TEXT;
