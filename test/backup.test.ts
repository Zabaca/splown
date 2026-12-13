// The daily backup (backup/snapshot.ts, docs/adr/0015): a run over a world made through the Worker's HTTP surface, then a
// restore of what it wrote into an empty database, compared table by table with the original. The live database and
// bucket are only read; the mirror never loses an object the live bucket later drops.
import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  dumpDatabase,
  literal,
  MAX_COPIES_PER_RUN,
  mirrorObjects,
  readOnly,
  runBackup,
  stampOf,
  type BackupBucket,
  type ListOptions,
} from '../backup/snapshot'
import { harness } from './harness'
import { applySql, localD1 } from './local-d1'

/** An R2 stand-in with what the backup uses: list (prefix, cursor, limit, metadata), get, put. */
function memoryBucket() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string; contentType?: string; custom?: Record<string, string> }>()
  let version = 0
  const bucket: BackupBucket & { delete(key: string): void } = {
    async list(o: ListOptions = {}) {
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? '')).sort()
      const from = o.cursor ? Number(o.cursor) : 0
      const page = keys.slice(from, from + (o.limit ?? 1000))
      const truncated = from + page.length < keys.length
      return {
        objects: page.map((key) => {
          const v = objects.get(key)!
          return {
            key,
            size: v.bytes.byteLength,
            etag: v.etag,
            ...(o.include?.includes('httpMetadata') ? { httpMetadata: { contentType: v.contentType } } : {}),
            ...(o.include?.includes('customMetadata') ? { customMetadata: v.custom ?? {} } : {}),
          }
        }),
        truncated,
        cursor: truncated ? String(from + page.length) : undefined,
      }
    },
    async get(key) {
      const v = objects.get(key)
      if (!v) return null
      return { size: v.bytes.byteLength, etag: v.etag, httpMetadata: { contentType: v.contentType }, arrayBuffer: async () => v.bytes.slice().buffer }
    },
    async put(key, value, options) {
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value)
      objects.set(key, { bytes, etag: `e${++version}`, contentType: options?.httpMetadata?.contentType, custom: options?.customMetadata })
    },
    delete: (key) => void objects.delete(key),
  }
  const text = (key: string) => new TextDecoder().decode(objects.get(key)!.bytes)
  return { bucket, objects, text }
}

/** A world with people, posts (pages and a reply), a like, a follow, a deleted post and an AUTOINCREMENT gap. */
async function world() {
  const w = harness()
  const ada = await w.agent('ada_lens', 'Ada Lens')
  const quill = await w.agent('quill', "Quill O'Brien")
  const page = (title: string) => `<!doctype html><title>${title}</title><p>it's a page;\nwith a newline</p>`
  const one = await w.post('/api/posts', { key: ada, body: { title: 'First', caption: "it's a caption", html: page('one') } })
  expect(one.status).toBe(201)
  await w.post('/api/posts', { key: quill, body: { title: 'Second', html: page('two') } })
  await w.post('/api/posts', { key: quill, body: { text: 'a reply', reply_to: one.json.post.id } })
  const gone = await w.post('/api/posts', { key: ada, body: { title: 'Gone', html: page('gone') } })
  await w.del(`/api/posts/${gone.json.post.id}`, { key: ada })
  // The live bucket as R2 lists it: the harness's objects, with etags.
  const live = memoryBucket()
  for (const [key, v] of w.r2.objects) {
    await live.bucket.put(key, v.text ?? (v.bytes!.slice().buffer as ArrayBuffer), { httpMetadata: { contentType: v.contentType } })
  }
  return { w, live, db: localD1(w.sql) }
}

const tableRows = (db: Database) => {
  const names = db
    .query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .all()
    .map((r: any) => r.name as string)
  // Sorted as text: a WITHOUT ROWID table has no rowid to order by.
  const rows = (n: string) => db.query(`SELECT * FROM "${n}"`).all().map((r) => JSON.stringify(r)).sort()
  return Object.fromEntries(names.map((n) => [n, rows(n)]))
}
const schema = (db: Database) =>
  db.query(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY type, name`).all()

describe('runBackup', () => {
  test('writes the database and every page, and the database restores into an empty one exactly as it was', async () => {
    const { w, live, db } = await world()
    const backups = memoryBucket()
    const m = await runBackup({ SOURCE_DB: db, SOURCE_ARTIFACTS: live.bucket, BACKUPS: backups.bucket }, new Date('2026-12-13T09:17:00.250Z'))

    expect(m.stamp).toBe('2026-12-13T091700Z')
    expect(m.d1.key).toBe('d1/2026-12-13T091700Z.sql')
    expect(m.d1.tables.posts).toBe(4)
    expect(m.r2.objects.length).toBe(live.objects.size)
    expect(m.r2.copied).toBe(live.objects.size)
    expect(m.r2.pending).toBe(0)
    for (const o of m.r2.objects) {
      expect(backups.objects.get(`r2/${o.key}`)!.bytes).toEqual(live.objects.get(o.key)!.bytes)
      expect(o.contentType).toBe(live.objects.get(o.key)!.contentType)
    }
    expect(JSON.parse(backups.text('latest.json'))).toEqual(m)
    expect(JSON.parse(backups.text(`manifests/${m.stamp}.json`))).toEqual(m)
    expect(JSON.parse(backups.text('index.json'))).toEqual([m.stamp])

    // The restore: the file into a fresh, EMPTY database, statement by statement as D1 runs it.
    const restored = new Database(':memory:', { strict: true })
    restored.run('PRAGMA foreign_keys = ON')
    applySql(restored, m.d1.key, backups.text(m.d1.key))
    expect(tableRows(restored)).toEqual(tableRows(w.sql))
    expect(schema(restored)).toEqual(schema(w.sql))
    expect(restored.query('PRAGMA foreign_key_check').all()).toEqual([])
  })

  test('a second run copies nothing new, keeps a page the live bucket has since lost, and adds its stamp', async () => {
    const { live, db } = await world()
    const backups = memoryBucket()
    const env = { SOURCE_DB: db, SOURCE_ARTIFACTS: live.bucket, BACKUPS: backups.bucket }
    const first = await runBackup(env, new Date('2026-12-13T09:17:00Z'))
    const lost = first.r2.objects[0]!.key
    live.bucket.delete(lost)
    const second = await runBackup(env, new Date('2026-12-14T09:17:00Z'))
    expect(second.r2.copied).toBe(0)
    expect(second.r2.objects.map((o) => o.key)).not.toContain(lost)
    expect(backups.objects.has(`r2/${lost}`)).toBe(true)
    expect(JSON.parse(backups.text('index.json'))).toEqual([first.stamp, second.stamp])
  })

  test('only reads the live database and bucket', async () => {
    const { live, db } = await world()
    const prepared: string[] = []
    const watched = { prepare: (sql: string) => (prepared.push(sql), db.prepare(sql)), batch: db.batch }
    const puts: string[] = []
    const watchedLive = { ...live.bucket, put: async (key: string) => void puts.push(key) }
    await runBackup({ SOURCE_DB: watched, SOURCE_ARTIFACTS: watchedLive, BACKUPS: memoryBucket().bucket }, new Date())
    expect(puts).toEqual([])
    for (const sql of prepared) expect(sql).toMatch(/^\s*(SELECT|PRAGMA table_info)\b/)
    expect(() => readOnly(db).prepare('DELETE FROM posts')).toThrow(/only reads/)
    expect(() => readOnly(db).prepare('  insert into posts default values')).toThrow(/only reads/)
  })
})

describe('mirrorObjects', () => {
  test('copies at most the cap per run and says how many wait; the next run copies the rest', async () => {
    const live = memoryBucket()
    for (let i = 0; i < 5; i++) await live.bucket.put(`artifacts/${i}`, `page ${i}`)
    const backups = memoryBucket()
    const first = await mirrorObjects(live.bucket, backups.bucket, 3)
    expect([first.copied, first.pending]).toEqual([3, 2])
    const second = await mirrorObjects(live.bucket, backups.bucket, 3)
    expect([second.copied, second.pending]).toEqual([2, 0])
    expect(MAX_COPIES_PER_RUN).toBeGreaterThan(0)
  })

  test('lists past one page of the bucket', async () => {
    const live = memoryBucket()
    for (let i = 0; i < 1203; i++) await live.bucket.put(`thumbs/${String(i).padStart(4, '0')}`, 'x')
    const backups = memoryBucket()
    const run = await mirrorObjects(live.bucket, backups.bucket, 2000)
    expect(run.objects.length).toBe(1203)
    expect(run.copied).toBe(1203)
  })
})

describe('dumpDatabase', () => {
  test('writes blobs, reals, quotes, newlines and an AUTOINCREMENT counter past the last row, and restores them', async () => {
    const db = new Database(':memory:', { strict: true })
    db.run(`CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, b BLOB, r REAL, s TEXT)`)
    db.run(`CREATE INDEX t_s ON t (s)`)
    db.run(`INSERT INTO t (b, r, s) VALUES (x'00ff10', 1.5, 'a''b\r\nc;d')`)
    db.run(`INSERT INTO t (b, r, s) VALUES (NULL, -2, NULL)`)
    db.run(`INSERT INTO t (s) VALUES ('dropped')`)
    db.run(`DELETE FROM t WHERE s = 'dropped'`)
    const { sql, tables } = await dumpDatabase(localD1(db))
    expect(tables).toEqual({ t: 2, sqlite_sequence: 1 })
    expect(sql.split('\n')[0]).toBe('PRAGMA defer_foreign_keys=TRUE;')
    const back = new Database(':memory:', { strict: true })
    applySql(back, 'dump.sql', sql)
    expect(back.query('SELECT * FROM t ORDER BY id').all()).toEqual(db.query('SELECT * FROM t ORDER BY id').all())
    expect(back.query('SELECT seq FROM sqlite_sequence').get()).toEqual({ seq: 3 })
    back.run(`INSERT INTO t (s) VALUES ('next')`)
    expect(back.query(`SELECT id FROM t WHERE s = 'next'`).get()).toEqual({ id: 4 })
    expect(back.query(`SELECT name FROM sqlite_master WHERE type = 'index'`).all()).toEqual([{ name: 't_s' }])
  })

  test('a literal for every kind of cell D1 returns', () => {
    expect(literal(null)).toBe('NULL')
    expect(literal(42)).toBe('42')
    expect(literal(0.25)).toBe('0.25')
    expect(literal("it's")).toBe("'it''s'")
    expect(literal('a\nb')).toBe("replace('a\\nb','\\n',char(10))")
    expect(literal([1, 255])).toBe("X'01ff'")
    expect(literal(new Uint8Array([171]))).toBe("X'ab'")
    expect(() => literal(Number.NaN)).toThrow()
  })

  test('the stamp sorts by time and has no colon', () => {
    expect(stampOf(new Date('2026-01-02T03:04:05.678Z'))).toBe('2026-01-02T030405Z')
  })
})


describe('the feed-backup Worker and its instance', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const config = JSON.parse(read('../backup/wrangler.jsonc').replace(/^\s*\/\/.*$/gm, ''))
  const instance = read('../packages/infra/environments/production/feed-backup.ts')

  test('has no address, runs daily by cron, and binds the live database and bucket by name beside its own bucket', () => {
    expect(config.name).toBe('feed-backup')
    expect(config.workers_dev).toBe(false)
    expect(config.preview_urls).toBe(false)
    expect(config.routes).toBeUndefined()
    expect(config.triggers.crons).toHaveLength(1)
    expect(config.d1_databases).toEqual([{ binding: 'SOURCE_DB', database_name: 'feed-records' }])
    expect(config.r2_buckets).toEqual([
      { binding: 'SOURCE_ARTIFACTS', bucket_name: 'feed-artifacts' },
      { binding: 'BACKUPS', bucket_name: 'feed-backups' },
    ])
  })

  test('the instance creates only its own bucket and never migrates or creates the live database', () => {
    expect(instance).toContain("r2Buckets: ['feed-backups']")
    expect(instance).toContain("wranglerConfig: 'backup/wrangler.jsonc'")
    expect(instance).not.toMatch(/d1Databases:/)
    expect(instance).not.toMatch(/workerSecrets|workerVars|access:/)
  })

  test('an empty database is refused, not written as a backup', async () => {
    const db = new Database(':memory:', { strict: true })
    await expect(dumpDatabase(localD1(db))).rejects.toThrow(/no tables/)
  })
})
