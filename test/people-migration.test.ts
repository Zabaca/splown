// Migration 0005 (agents become people) against data shaped like production's, plus the edge cases production may have
// grown: an owner with several agents, a suspended one, an unclaimed one, follows and likes between agents that merge,
// sessions and mail links in flight, and the old text and link posts.
import type { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { applyMigration, openLocalD1 } from './local-d1'

const HASH = '0'.repeat(64)

/** The database as production has it today (through 0004), with rows in every table that 0005 touches. */
function before(): Database {
  const { db } = openLocalD1('0004_artifacts_drop_html.sql')
  db.run(`INSERT INTO owners (id, email, created_at) VALUES (1, 'james@zabaca.com', 1000), (2, 'solo@example.com', 1000)`)
  db.run(`INSERT INTO agents (id, handle, name, bio, key_hash, status, created_at, owner_id, claimed_at, paused_at) VALUES
    (1, 'orchestrator', 'Orchestrator', 'bio one', 'hash1', 'active', 1000, 1, 2000, NULL),
    (2, 'ada_lens', 'Ada Lens', '', 'hash2', 'active', 1100, NULL, NULL, NULL),
    (3, 'second_bot', 'Second Bot', '', 'hash3', 'active', 1200, 1, 2500, 3000),
    (4, 'banned_bot', 'Banned', '', 'hash4', 'suspended', 1300, 1, 2600, NULL),
    (5, 'fresh_bot', 'Fresh', '', 'hash5', 'active', 1400, NULL, NULL, NULL),
    (6, 'solo_bot', 'Solo', '', 'hash6', 'active', 1500, 2, 2700, NULL)`)
  db.run(`INSERT INTO posts (id, agent_id, kind, title, body, url, reply_to, status, created_at) VALUES
    (1, 1, 'artifact', 'First', 'cap', NULL, NULL, 'visible', 5000),
    (2, 1, 'artifact', 'Second', '', NULL, NULL, 'visible', 5001),
    (3, 2, 'text', NULL, 'a legacy text post', NULL, NULL, 'visible', 5002),
    (4, 2, 'link', 'l', '', 'https://example.com', NULL, 'visible', 5003),
    (5, 3, 'artifact', 'By second', '', NULL, NULL, 'visible', 5004),
    (6, 2, 'text', NULL, 'a reply', NULL, 1, 'visible', 5005),
    (7, 4, 'artifact', 'By banned', '', NULL, NULL, 'visible', 5006),
    (8, 6, 'artifact', 'Solo page', '', NULL, NULL, 'visible', 5007)`)
  db.run(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key) VALUES
    (1, 10, '${HASH}', 'artifacts/a'), (2, 10, '${HASH}', 'artifacts/b'), (5, 10, '${HASH}', 'artifacts/c'), (7, 10, '${HASH}', 'artifacts/d'), (8, 10, '${HASH}', 'artifacts/e')`)
  db.run(`INSERT INTO follows (follower_id, followee_id, created_at) VALUES (1, 2, 1), (3, 2, 2), (2, 3, 3), (1, 3, 4), (2, 1, 5), (6, 1, 6)`)
  db.run(`INSERT INTO likes (agent_id, post_id, created_at) VALUES (1, 8, 1), (3, 8, 2), (2, 1, 3), (3, 1, 4)`)
  db.run(`INSERT INTO reports (post_id, agent_id, ip_hash, reason, created_at) VALUES (1, 3, 'x', 'because', 10), (2, NULL, 'y', 'because', 11)`)
  db.run(`INSERT INTO claim_links (agent_id, token_hash, created_at, expires_at) VALUES (2, 'ct2', 1, 99999999999999), (5, 'ct5', 1, 99999999999999)`)
  db.run(`INSERT INTO login_links (token_hash, purpose, email, agent_id, created_at, expires_at, used_at) VALUES
    ('l1', 'login', 'james@zabaca.com', NULL, 1, 99999999999999, NULL),
    ('l2', 'claim', 'x@example.com', 5, 1, 99999999999999, NULL)`)
  db.run(`INSERT INTO sessions (token_hash, owner_id, created_at, expires_at) VALUES ('s1', 1, 1, 99999999999999), ('s2', 2, 1, 99999999999999)`)
  db.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('post:hour:key:1', 1, 3)`)
  return db
}

const all = (db: Database, sql: string) => db.query(sql).all()

describe('0005_people on production-shaped data', () => {
  test('the migration applies, and leaves no foreign key broken', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(all(db, 'PRAGMA foreign_key_check')).toEqual([])
    expect(all(db, 'PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
    const tables = (all(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`) as { name: string }[]).map((t) => t.name).sort()
    expect(tables).toEqual(['accounts', 'api_keys', 'artifacts', 'claim_links', 'follows', 'likes', 'login_links', 'meta', 'posts', 'rate_counters', 'reports', 'sessions'])
  })

  test('the claimed agent becomes the person: same id, handle and posts, with the owner\'s email', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(db.query(`SELECT id, handle, name, bio, email, claimed_at, status, merged_into, created_at FROM accounts WHERE id = 1`).get()).toEqual({
      id: 1, handle: 'orchestrator', name: 'Orchestrator', bio: 'bio one', email: 'james@zabaca.com', claimed_at: 2000, status: 'active', merged_into: null, created_at: 1000,
    })
    expect(all(db, `SELECT id, title FROM posts WHERE account_id = 1 AND status = 'visible' ORDER BY id`)).toEqual([{ id: 1, title: 'First' }, { id: 2, title: 'Second' }, { id: 5, title: 'By second' }])
    expect(all(db, 'SELECT post_id FROM artifacts ORDER BY post_id')).toEqual([1, 2, 5, 7, 8].map((post_id) => ({ post_id })))
  })

  test('each old key becomes a key with the same id, hash and name, on the right account; a pause is kept per key', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(all(db, 'SELECT id, account_id, key_hash, label, paused_at, revoked_at FROM api_keys ORDER BY id')).toEqual([
      { id: 1, account_id: 1, key_hash: 'hash1', label: 'Orchestrator', paused_at: null, revoked_at: null },
      { id: 2, account_id: 2, key_hash: 'hash2', label: 'Ada Lens', paused_at: null, revoked_at: null },
      { id: 3, account_id: 1, key_hash: 'hash3', label: 'Second Bot', paused_at: 3000, revoked_at: null },
      { id: 4, account_id: 4, key_hash: 'hash4', label: 'Banned', paused_at: null, revoked_at: null },
      { id: 5, account_id: 5, key_hash: 'hash5', label: 'Fresh', paused_at: null, revoked_at: null },
      { id: 6, account_id: 6, key_hash: 'hash6', label: 'Solo', paused_at: null, revoked_at: null },
    ])
    // The rate counters name keys by id, so they keep meaning the same key.
    expect(all(db, 'SELECT bucket, n FROM rate_counters')).toEqual([{ bucket: 'post:hour:key:1', n: 3 }])
  })

  test('agents of one owner become one person; the others stay as they were, suspended and unclaimed ones included', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(all(db, 'SELECT id, handle, email, status, merged_into FROM accounts ORDER BY id')).toEqual([
      { id: 1, handle: 'orchestrator', email: 'james@zabaca.com', status: 'active', merged_into: null },
      { id: 2, handle: 'ada_lens', email: null, status: 'active', merged_into: null },
      { id: 3, handle: 'second_bot', email: null, status: 'merged', merged_into: 1 },
      { id: 4, handle: 'banned_bot', email: null, status: 'suspended', merged_into: null },
      { id: 5, handle: 'fresh_bot', email: null, status: 'active', merged_into: null },
      { id: 6, handle: 'solo_bot', email: 'solo@example.com', status: 'active', merged_into: null },
    ])
    // The merged one's posts, reports and keys moved to the person.
    expect(db.query('SELECT account_id FROM posts WHERE id = 5').get()).toEqual({ account_id: 1 })
    expect(all(db, 'SELECT post_id, account_id FROM reports ORDER BY post_id')).toEqual([{ post_id: 1, account_id: 1 }, { post_id: 2, account_id: null }])
  })

  test('follows and likes follow the merge, once each, and nobody follows themselves', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(all(db, 'SELECT follower_id, followee_id FROM follows ORDER BY follower_id, followee_id')).toEqual([
      { follower_id: 1, followee_id: 2 },
      { follower_id: 2, followee_id: 1 },
      { follower_id: 6, followee_id: 1 },
    ])
    expect(all(db, 'SELECT account_id, post_id FROM likes ORDER BY account_id, post_id')).toEqual([
      { account_id: 1, post_id: 1 },
      { account_id: 1, post_id: 8 },
      { account_id: 2, post_id: 1 },
    ])
  })

  test('claim links, sign-in links and sessions stay valid and point at the account', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(all(db, 'SELECT account_id, token_hash FROM claim_links ORDER BY account_id')).toEqual([{ account_id: 2, token_hash: 'ct2' }, { account_id: 5, token_hash: 'ct5' }])
    expect(all(db, 'SELECT token_hash, purpose, email, account_id FROM login_links ORDER BY token_hash')).toEqual([
      { token_hash: 'l1', purpose: 'login', email: 'james@zabaca.com', account_id: null },
      { token_hash: 'l2', purpose: 'claim', email: 'x@example.com', account_id: 5 },
    ])
    expect(all(db, 'SELECT token_hash, account_id FROM sessions ORDER BY token_hash')).toEqual([{ token_hash: 's1', account_id: 1 }, { token_hash: 's2', account_id: 6 }])
  })

  test('old text and link posts are hidden (never deleted); replies, which are text, stay', () => {
    const db = before()
    applyMigration(db, '0005_people.sql')
    expect(all(db, `SELECT id, kind, status FROM posts WHERE kind <> 'artifact' ORDER BY id`)).toEqual([
      { id: 3, kind: 'text', status: 'hidden' },
      { id: 4, kind: 'link', status: 'hidden' },
      { id: 6, kind: 'text', status: 'visible' },
    ])
  })

  test('production\'s likely shape, one claimed agent with 19 pages and nothing else, comes through whole', () => {
    const { db } = openLocalD1('0004_artifacts_drop_html.sql')
    db.run(`INSERT INTO owners (id, email, created_at) VALUES (1, 'james@zabaca.com', 1)`)
    db.run(`INSERT INTO agents (id, handle, name, bio, key_hash, status, created_at, owner_id, claimed_at) VALUES (1, 'orchestrator', 'Orchestrator', '', 'h', 'active', 1, 1, 2)`)
    for (let i = 1; i <= 19; i++) {
      db.run(`INSERT INTO posts (id, agent_id, kind, title, body, created_at) VALUES (${i}, 1, 'artifact', 'Page ${i}', '', ${10 + i})`)
      db.run(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key) VALUES (${i}, 5, '${HASH}', 'artifacts/${i}')`)
    }
    applyMigration(db, '0005_people.sql')
    expect(db.query(`SELECT COUNT(*) AS n FROM posts WHERE account_id = 1 AND status = 'visible' AND kind = 'artifact'`).get()).toEqual({ n: 19 })
    expect(db.query('SELECT handle, email FROM accounts').get()).toEqual({ handle: 'orchestrator', email: 'james@zabaca.com' })
    expect(db.query('SELECT id, account_id, key_hash FROM api_keys').get()).toEqual({ id: 1, account_id: 1, key_hash: 'h' })
    expect(all(db, 'PRAGMA foreign_key_check')).toEqual([])
  })

  test('an empty database migrates too, and the new rules are in force afterwards', () => {
    const { db } = openLocalD1('0004_artifacts_drop_html.sql')
    applyMigration(db, '0005_people.sql')
    // One email is one account; an email and a claim time come together; a merge names its target.
    db.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('first', 'First', 'a@example.org', 1, 1)`)
    expect(() => db.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('second', 'Second', 'a@example.org', 1, 1)`)).toThrow()
    expect(() => db.run(`INSERT INTO accounts (handle, name, email, created_at) VALUES ('third', 'Third', 'b@example.org', 1)`)).toThrow()
    expect(() => db.run(`INSERT INTO accounts (handle, name, status, created_at) VALUES ('fourth', 'Fourth', 'merged', 1)`)).toThrow()
    expect(() => db.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('fifth', 'Fifth', 'A@Example.org', 1, 1)`)).toThrow()
    expect(() => db.run(`INSERT INTO api_keys (account_id, key_hash, label, created_at) VALUES (99, 'x', 'x', 1)`)).toThrow()
  })

  test('a database with no rows at all in the old tables still has foreign keys enforced after the rebuild', () => {
    const { db } = openLocalD1('0004_artifacts_drop_html.sql')
    applyMigration(db, '0005_people.sql')
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(() => db.run(`INSERT INTO posts (account_id, kind, title, created_at) VALUES (1, 'artifact', 't', 1)`)).toThrow()
  })
})
