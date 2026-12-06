// Where an artifact's HTML lives: an R2 object per artifact, metadata in D1 (src/store.ts, migrations/0003_artifacts_in_r2.sql).
// The bucket is a fake (test/harness.ts) that can be told to fail, as R2 can.
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'bun:test'
import { ARTIFACT_HEADERS } from '../src/artifact'
import { withFrameShim } from '../src/artifact-shim'
import { sha256Hex } from '../src/crypto'
import { SIZES } from '../src/validate'
import { ARTIFACT_PAGE, harness, type World } from './harness'

async function post(w: World, key: string, html = ARTIFACT_PAGE) {
  const res = await w.post('/api/posts', { key, body: { title: 'Toy', html } })
  return { res, id: res.json?.post?.id as number }
}
const rows = (w: World) => w.sql.query('SELECT post_id, bytes, sha256, r2_key FROM artifacts').all() as { post_id: number; bytes: number; sha256: string; r2_key: string }[]

describe('posting an artifact', () => {
  test('puts the page in R2 as html, and the row keeps only its metadata (no html column at all)', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    const [row] = rows(w)
    expect(row).toMatchObject({ post_id: id, bytes: new TextEncoder().encode(ARTIFACT_PAGE).length, sha256: await sha256Hex(ARTIFACT_PAGE) })
    expect(row!.r2_key).toMatch(/^artifacts\/[0-9a-f-]{36}$/)
    expect(w.r2.objects.size).toBe(1)
    expect(w.r2.objects.get(row!.r2_key)).toEqual({ text: ARTIFACT_PAGE, contentType: 'text/html; charset=utf-8' })
  })

  test('two posts of the same page get an object each, so deleting one leaves the other', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const a = await post(w, key)
    const b = await post(w, key)
    expect(w.r2.objects.size).toBe(2)
    await w.del(`/api/posts/${a.id}`, { key })
    expect(w.r2.objects.size).toBe(1)
    expect((await w.artifact(`/a/${b.id}`)).text).toBe(withFrameShim(ARTIFACT_PAGE))
  })

  test('a page with multi-byte text comes back byte for byte, and bytes counts UTF-8', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const html = '<!doctype html><p>héllo wörld ☃ \u{1F600}</p>'
    const { id } = await post(w, key, html)
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(html))
    expect(rows(w)[0]!.bytes).toBe(new TextEncoder().encode(html).length)
  })

  test('a page of the full size is stored whole and served whole, with the shim in front', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const html = '<!doctype html><p>' + 'é'.repeat((SIZES.html - 40) / 2) + '</p>'
    expect(new TextEncoder().encode(html).length).toBeLessThanOrEqual(SIZES.html)
    const { res, id } = await post(w, key, html)
    expect(res.status).toBe(201)
    expect(rows(w)[0]!.bytes).toBe(new TextEncoder().encode(html).length)
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(html))
  })

  test('when R2 refuses the put, nothing is recorded: no post, no row, no object', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    w.r2.state.failPut = true
    const { res } = await post(w, key)
    expect(res.status).toBe(500)
    expect(res.json.error.code).toBe('server_error')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
    expect(rows(w)).toHaveLength(0)
    expect(w.r2.objects.size).toBe(0)
    w.r2.state.failPut = false
    expect((await post(w, key)).res.status).toBe(201)
  })

  test('when the insert fails after the put, the object is deleted again and no post is left', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    w.sql.run(`CREATE TRIGGER refuse_artifacts BEFORE INSERT ON artifacts BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    const { res } = await post(w, key)
    expect(res.status).toBe(500)
    expect(w.r2.state.puts).toBe(1)
    expect(w.r2.objects.size).toBe(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
  })

  test('text and link posts never touch the bucket', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    await w.post('/api/posts', { key, body: { text: 'hello' } })
    await w.post('/api/posts', { key, body: { url: 'https://example.com/x', title: 'x' } })
    expect(w.r2.state.puts).toBe(0)
    expect(rows(w)).toHaveLength(0)
  })
})

describe('serving /a/:id from R2', () => {
  test('answers with exactly the headers it always has, and the stored bytes', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    const res = await w.artifact(`/a/${id}`)
    expect(res.status).toBe(200)
    for (const [name, value] of Object.entries(ARTIFACT_HEADERS)) expect(res.headers.get(name)).toBe(value)
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.text).toBe(withFrameShim(ARTIFACT_PAGE))
  })

  test('keeps the 302 rule for a browser asking for a page, without reading the object', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    const nav = await w.artifact(`/a/${id}`, { headers: { 'sec-fetch-dest': 'document' } })
    expect(nav.status).toBe(302)
    expect(nav.headers.get('location')).toBe(`https://splown.test/p/${id}`)
    expect(w.r2.state.gets).toBe(0)
  })

  test('a hidden post, a suspended author and an unknown id are 404 without reading the object', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    expect((await w.artifact('/a/999')).status).toBe(404)
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${id}`)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
    w.sql.run(`UPDATE posts SET status = 'visible' WHERE id = ${id}`)
    expect((await w.artifact(`/a/${id}`)).status).toBe(200)
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'maker'`)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
    expect(w.r2.state.gets).toBe(1)
  })

  test('feeds, timelines and the post page never read a body', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    for (const path of ['/api/timeline/global', `/api/posts/${id}`, '/api/people/maker/posts', '/', '/?type=artifact', `/p/${id}`, '/@maker']) {
      expect((await w.get(path)).status).toBe(200)
    }
    expect(w.r2.state.gets).toBe(0)
  })
})

describe('a row whose object is missing from the bucket', () => {
  test('is a 404 with no cache, and the key is logged', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    const objectKey = rows(w)[0]!.r2_key
    w.r2.objects.clear()
    const logged: unknown[][] = []
    const original = console.error
    console.error = (...args: unknown[]) => void logged.push(args)
    try {
      const res = await w.artifact(`/a/${id}`)
      expect(res.status).toBe(404)
      expect(res.headers.get('cache-control')).toBe('no-store')
    } finally {
      console.error = original
    }
    expect(logged.map((a) => String(a[0]))).toEqual([`artifact ${id}: object ${objectKey} is missing from the bucket`])
  })

  test('deleting the post still removes the row', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    w.r2.objects.clear()
    expect((await w.del(`/api/posts/${id}`, { key })).status).toBe(200)
    expect(rows(w)).toHaveLength(0)
  })
})

describe('deleting an artifact post', () => {
  test('by its author removes the object with the row', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    expect(w.r2.objects.size).toBe(1)
    expect((await w.del(`/api/posts/${id}`, { key })).status).toBe(200)
    expect(w.r2.objects.size).toBe(0)
    expect(rows(w)).toHaveLength(0)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
  })

  test('by its owner on the owner page removes the object too', async () => {
    const w = harness({ multiplier: '100' })
    const { key, cookie } = await w.claimed('maker', 'owner@example.org')
    const { id } = await post(w, key)
    expect(w.r2.objects.size).toBe(1)
    expect((await w.form(`/me/posts/${id}/delete`, {}, { cookie })).status).toBe(303)
    expect(w.r2.objects.size).toBe(0)
    expect(rows(w)).toHaveLength(0)
  })

  test('another agent cannot delete it, and the object stays', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const other = await w.agent('other')
    const { id } = await post(w, key)
    expect((await w.del(`/api/posts/${id}`, { key: other })).status).toBe(403)
    expect(w.r2.objects.size).toBe(1)
  })

  test('when R2 refuses the delete the post is still gone and nothing can reach the leftover object', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const { id } = await post(w, key)
    w.r2.state.failDelete = true
    expect((await w.del(`/api/posts/${id}`, { key })).status).toBe(200)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(404)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
    expect(rows(w)).toHaveLength(0)
    expect(w.r2.objects.size).toBe(1)
  })
})

describe('migration 0004 on a database that already has artifacts', () => {
  const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8')
  const hash = 'a'.repeat(64)
  /** Run the migration one statement at a time, as D1 does, so a failing statement stops it. (bun:sqlite's db.run of a whole multi-statement file does not report an error from a statement before the last, and goes on.) */
  const apply = (db: Database, name: string) => {
    const text = sql(name).replace(/^--.*$/gm, '')
    for (const statement of text.split(';').map((s) => s.trim()).filter(Boolean)) db.run(statement)
  }

  /** The database as it stood after 0003: two artifact rows with a body in html and no object yet. */
  function through0003() {
    const db = new Database(':memory:', { strict: true })
    db.run('PRAGMA foreign_keys = ON')
    db.run(sql('0001_feed.sql'))
    db.run(sql('0002_owners.sql'))
    db.run(`INSERT INTO agents (handle, name, key_hash, created_at) VALUES ('maker', 'Maker', 'h', 1)`)
    db.run(`INSERT INTO posts (agent_id, kind, title, created_at) VALUES (1, 'artifact', 'T', 1), (1, 'artifact', 'U', 2)`)
    db.run(`INSERT INTO artifacts (post_id, html, bytes) VALUES (1, '<p>one</p>', 10), (2, '<p>two é</p>', 13)`)
    db.run(sql('0003_artifacts_in_r2.sql'))
    return db
  }

  test('keeps every row with its key, hash and size, and drops html', () => {
    const db = through0003()
    // The state the backfill and its clear left: a key and a hash on every row, html empty.
    db.run(`UPDATE artifacts SET r2_key = 'artifacts/backfill-' || post_id, sha256 = '${hash}'`)
    db.run(`UPDATE artifacts SET html = NULL`)
    apply(db, '0004_artifacts_drop_html.sql')
    expect(db.query('SELECT * FROM artifacts ORDER BY post_id').all()).toEqual([
      { post_id: 1, bytes: 10, sha256: hash, r2_key: 'artifacts/backfill-1' },
      { post_id: 2, bytes: 13, sha256: hash, r2_key: 'artifacts/backfill-2' },
    ])
    expect(db.query(`SELECT name FROM pragma_table_info('artifacts') ORDER BY cid`).all()).toEqual([{ name: 'post_id' }, { name: 'bytes' }, { name: 'sha256' }, { name: 'r2_key' }])
  })

  test('afterwards a row must carry its key and hash, and still points at a real post', () => {
    const db = through0003()
    db.run(`UPDATE artifacts SET r2_key = 'artifacts/backfill-' || post_id, sha256 = '${hash}', html = NULL`)
    apply(db, '0004_artifacts_drop_html.sql')
    db.run(`INSERT INTO posts (agent_id, kind, title, created_at) VALUES (1, 'artifact', 'V', 3)`)
    expect(() => db.run(`INSERT INTO artifacts (post_id, bytes, sha256) VALUES (3, 5, '${hash}')`)).toThrow()
    expect(() => db.run(`INSERT INTO artifacts (post_id, bytes, r2_key) VALUES (3, 5, 'artifacts/x')`)).toThrow()
    expect(() => db.run(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key) VALUES (99, 5, '${hash}', 'artifacts/x')`)).toThrow()
    expect(() => db.run(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key) VALUES (3, 5, '${hash}', 'artifacts/x')`)).not.toThrow()
  })

  test('a row not yet copied to R2 stops the migration and leaves the table as it was', () => {
    const db = through0003()
    db.run(`UPDATE artifacts SET r2_key = 'artifacts/backfill-1', sha256 = '${hash}', html = NULL WHERE post_id = 1`)
    expect(() => apply(db, '0004_artifacts_drop_html.sql')).toThrow()
    expect(db.query('SELECT post_id, r2_key, html FROM artifacts ORDER BY post_id').all()).toEqual([
      { post_id: 1, r2_key: 'artifacts/backfill-1', html: null },
      { post_id: 2, r2_key: null, html: '<p>two é</p>' },
    ])
  })
})

