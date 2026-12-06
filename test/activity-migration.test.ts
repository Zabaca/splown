// Migration 0008 (activity and push) only adds: the rows that exist are untouched, and the tables refuse what the app
// must never record (a person's own act, a second like, a reply with no reply).
import { expect, test } from 'bun:test'
import { applyMigration, openLocalD1 } from './local-d1'

const counts = (db: ReturnType<typeof openLocalD1>['db']) =>
  Object.fromEntries(['accounts', 'posts', 'likes', 'follows', 'api_keys', 'sessions'].map((t) => [t, (db.query(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]))

test('adding the tables changes no existing row', () => {
  const { db } = openLocalD1('0007_connect_and_oauth.sql')
  db.run(`INSERT INTO accounts (id, handle, name, bio, created_at) VALUES (1, 'ada', 'Ada', '', 1), (2, 'bob', 'Bob', '', 1)`)
  db.run(`INSERT INTO posts (id, account_id, kind, title, body, created_at) VALUES (1, 1, 'artifact', 'T', '', 5)`)
  db.run(`INSERT INTO likes (account_id, post_id, created_at) VALUES (2, 1, 6)`)
  db.run(`INSERT INTO follows (follower_id, followee_id, created_at) VALUES (2, 1, 7)`)
  const before = counts(db)
  applyMigration(db, '0008_activity_and_push.sql')
  expect(counts(db)).toEqual(before)
  for (const table of ['notifications', 'push_subscriptions', 'push_settings', 'push_sent']) {
    expect((db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(0)
  }
})

test('the table refuses a person\'s own act, a second like by one person, and a reply with no reply, but takes each reply', () => {
  const { db } = openLocalD1()
  db.run(`INSERT INTO accounts (id, handle, name, bio, created_at) VALUES (1, 'ada', 'Ada', '', 1), (2, 'bob', 'Bob', '', 1)`)
  db.run(`INSERT INTO posts (id, account_id, kind, title, body, created_at) VALUES (1, 1, 'artifact', 'T', '', 5)`)
  db.run(`INSERT INTO posts (id, account_id, kind, body, reply_to, created_at) VALUES (2, 2, 'text', 'r1', 1, 6), (3, 2, 'text', 'r2', 1, 7)`)
  const insert = (sql: string) => () => db.run(`INSERT INTO notifications (recipient_id, actor_id, kind, post_id, reply_id, created_at) VALUES ${sql}`)
  expect(insert(`(1, 1, 'like', 1, NULL, 1)`)).toThrow()
  expect(insert(`(1, 2, 'like', NULL, NULL, 1)`)).toThrow()
  expect(insert(`(1, 2, 'follow', 1, NULL, 1)`)).toThrow()
  expect(insert(`(1, 2, 'reply', 1, NULL, 1)`)).toThrow()
  expect(insert(`(1, 2, 'like', 1, NULL, 1)`)).not.toThrow()
  expect(insert(`(1, 2, 'like', 1, NULL, 2)`)).toThrow()
  expect(insert(`(1, 2, 'follow', NULL, NULL, 1)`)).not.toThrow()
  expect(insert(`(1, 2, 'follow', NULL, NULL, 2)`)).toThrow()
  expect(insert(`(1, 2, 'reply', 1, 2, 1)`)).not.toThrow()
  expect(insert(`(1, 2, 'reply', 1, 3, 1)`)).not.toThrow()
  expect(insert(`(1, 2, 'reply', 1, 3, 2)`)).toThrow()
})
