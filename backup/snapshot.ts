/**
 * One run of the daily backup (docs/adr/0015, restore steps in docs/backups.md): the D1 database `feed-records` as a
 * SQL file in the format D1's own export writes, and every object of the R2 bucket `feed-artifacts` copied into the
 * bucket `feed-backups`. It only READS the live database and bucket: the database goes through `readOnly`, which
 * refuses anything but a SELECT or a PRAGMA table_info, and the live bucket is typed as list and get.
 *
 * What lands in `feed-backups`:
 *   d1/<stamp>.sql          the whole database, schema and rows (`wrangler d1 execute <db> --file` takes it)
 *   r2/<key>                a copy of the live object <key>; copied once, never deleted, so a page deleted
 *                           (or lost) after a run stays restorable
 *   manifests/<stamp>.json  what that run saw: row counts per table, the live objects and their sizes
 *   latest.json, index.json the newest manifest, and every stamp so far (R2 has no listing in wrangler)
 */

export type Cell = string | number | null | ArrayBuffer | ArrayBufferView | number[]

export interface ReadStmt {
  all(): Promise<{ results: unknown[] }>
}

/** The D1 binding as the backup uses it. A batch is one transaction, so every table is read at one moment. */
export interface ReadDb {
  prepare(sql: string): ReadStmt
  batch(statements: any[]): Promise<Array<{ results?: unknown[] }>>
}

export interface ListedObject {
  key: string
  size: number
  etag: string
  httpMetadata?: { contentType?: string }
  customMetadata?: Record<string, string>
}

export interface GotObject {
  size: number
  etag: string
  httpMetadata?: { contentType?: string }
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface ListOptions {
  prefix?: string
  cursor?: string
  limit?: number
  include?: ('httpMetadata' | 'customMetadata')[]
}

/** The live bucket as the backup sees it: it can list and read, nothing else. */
export interface ReadBucket {
  list(options?: ListOptions): Promise<{ objects: ListedObject[]; truncated: boolean; cursor?: string }>
  get(key: string): Promise<GotObject | null>
}

export interface BackupBucket extends ReadBucket {
  put(
    key: string,
    value: ArrayBuffer | string,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<unknown>
}

export interface Manifest {
  stamp: string
  startedAt: string
  finishedAt: string
  d1: { key: string; bytes: number; tables: Record<string, number> }
  r2: {
    /** Every live object at the end of the run, all of them in the mirror unless `pending` says otherwise. */
    objects: { key: string; size: number; etag: string; contentType?: string }[]
    /** Objects this run copied into the mirror. */
    copied: number
    /** Live objects not yet in the mirror (the per-run cap was reached); the next run copies them. */
    pending: number
  }
}

/** Copies per run, so one run stays well inside a Worker's limits; what is left is copied by the next. */
export const MAX_COPIES_PER_RUN = 300
const MIRROR = 'r2/'

/** The database, refusing every statement that could write. */
export function readOnly(db: ReadDb): ReadDb {
  return {
    prepare(sql) {
      if (!/^\s*(SELECT\b|PRAGMA\s+table_info\b)/i.test(sql)) throw new Error(`the backup only reads: refused ${sql.slice(0, 60)}`)
      return db.prepare(sql)
    },
    batch: (statements) => db.batch(statements),
  }
}

/** `2026-12-13T09:17:00.123Z` as `2026-12-13T091700Z`: sorts by time and needs no escaping in a key. */
export function stampOf(at: Date): string {
  return at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '')
}

const escapeId = (id: string) => `"${id.replace(/"/g, '""')}"`

/** A string literal on one line, as D1's export writes it (a newline becomes char(10) through replace). */
function quote(text: string): string {
  let lf = false
  let cr = false
  let out = `'${text.replace(/'|(\n)|(\r)/g, (_, n, r) => (n ? ((lf = true), '\\n') : r ? ((cr = true), '\\r') : "''"))}'`
  if (cr) out = `replace(${out},'\\r',char(13))`
  if (lf) out = `replace(${out},'\\n',char(10))`
  return out
}

function bytesOf(cell: ArrayBuffer | ArrayBufferView | number[]): Uint8Array {
  if (Array.isArray(cell)) return Uint8Array.from(cell)
  if (cell instanceof ArrayBuffer) return new Uint8Array(cell)
  return new Uint8Array(cell.buffer, cell.byteOffset, cell.byteLength)
}

export function literal(cell: Cell): string {
  if (cell === null || cell === undefined) return 'NULL'
  if (typeof cell === 'number') {
    if (!Number.isFinite(cell)) throw new Error(`cannot write the number ${cell}`)
    return String(cell)
  }
  if (typeof cell === 'string') return quote(cell)
  return `X'${Array.from(bytesOf(cell), (b) => b.toString(16).padStart(2, '0')).join('')}'`
}

/**
 * The whole database as SQL, in the shape of D1's own export (miniflare's dumpSql, a port of it) but with every CREATE
 * TABLE first: deferred foreign keys, the tables, their rows, sqlite_sequence last, then indexes, triggers and views. D1's own `_cf_`
 * tables are left out. Every table's rows are read in ONE batch, so the file is one moment of the database.
 */
export async function dumpDatabase(source: ReadDb): Promise<{ sql: string; tables: Record<string, number> }> {
  const db = readOnly(source)
  const schema = (
    await db
      .prepare(
        `SELECT name, type, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL ORDER BY name = 'sqlite_sequence', rowid`,
      )
      .all()
  ).results as { name: string; sql: string }[]
  const tables = schema.filter((t) => !t.name.startsWith('_cf_') && (t.name === 'sqlite_sequence' || !t.name.startsWith('sqlite_')))
  // An empty database here means the binding points at the wrong one; a file of nothing would pass for a backup.
  if (!tables.some((t) => t.name !== 'sqlite_sequence')) throw new Error('the database has no tables: refusing to write an empty backup')
  for (const t of tables) {
    if (/^CREATE\s+VIRTUAL\s+TABLE/i.test(t.sql)) throw new Error(`cannot back up the virtual table ${t.name}`)
  }
  const columns: string[][] = []
  for (const t of tables) {
    const info = (await db.prepare(`PRAGMA table_info(${escapeId(t.name)})`).all()).results as { name: string }[]
    columns.push(info.map((c) => c.name))
  }
  const reads = await db.batch(
    tables.map((t, i) => db.prepare(`SELECT ${columns[i]!.map(escapeId).join(', ')} FROM ${escapeId(t.name)}`)),
  )
  // Every table before any row: a row whose foreign key names a table made later (a table rebuilt by a migration comes
  // after the tables that reference it) is refused while that table does not exist, deferred keys or not.
  const lines = ['PRAGMA defer_foreign_keys=TRUE;']
  for (const t of tables) if (t.name !== 'sqlite_sequence') lines.push(`${t.sql};`)
  const counts: Record<string, number> = {}
  tables.forEach((t, i) => {
    if (t.name === 'sqlite_sequence') lines.push('DELETE FROM sqlite_sequence;')
    const names = columns[i]!
    const rows = (reads[i]?.results ?? []) as Record<string, Cell>[]
    counts[t.name] = rows.length
    const head = `INSERT INTO ${escapeId(t.name)} (${names.map(escapeId).join(',')}) VALUES(`
    for (const row of rows) lines.push(`${head}${names.map((n) => literal(row[n] ?? null)).join(',')});`)
  })
  const rest = (
    await db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('index', 'trigger', 'view') ORDER BY type COLLATE NOCASE, rowid`)
      .all()
  ).results as { name: string; sql: string }[]
  for (const r of rest) lines.push(`${r.sql};`)
  return { sql: `${lines.join('\n')}\n`, tables: counts }
}

async function listAll(bucket: ReadBucket, prefix?: string, include?: ListOptions['include']): Promise<ListedObject[]> {
  const out: ListedObject[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000, include })
    out.push(...page.objects)
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return out
}

/**
 * Copies every live object the mirror does not hold yet (by key, and by the live etag the copy records), up to
 * `cap`. Never deletes or overwrites a live object; never deletes from the mirror.
 */
export async function mirrorObjects(
  live: ReadBucket,
  backups: BackupBucket,
  cap = MAX_COPIES_PER_RUN,
): Promise<{ objects: ListedObject[]; copied: number; pending: number }> {
  const objects = await listAll(live, undefined, ['httpMetadata'])
  const held = new Map<string, string | undefined>()
  for (const o of await listAll(backups, MIRROR, ['customMetadata'])) held.set(o.key.slice(MIRROR.length), o.customMetadata?.sourceEtag)
  const missing = objects.filter((o) => held.get(o.key) !== o.etag)
  let copied = 0
  for (const o of missing.slice(0, cap)) {
    const body = await live.get(o.key)
    if (!body) continue // deleted since the listing
    await backups.put(`${MIRROR}${o.key}`, await body.arrayBuffer(), {
      httpMetadata: { contentType: body.httpMetadata?.contentType },
      customMetadata: { sourceEtag: body.etag },
    })
    copied++
  }
  return { objects, copied, pending: Math.max(0, missing.length - cap) }
}

async function readJson<T>(bucket: ReadBucket, key: string): Promise<T | null> {
  const got = await bucket.get(key)
  return got ? (JSON.parse(new TextDecoder().decode(await got.arrayBuffer())) as T) : null
}

/**
 * One backup run. The objects are copied before AND after the database is read, so an object behind any row in the
 * dump that still exists is in the mirror by the end (a post made during the run included).
 */
export async function runBackup(
  env: { SOURCE_DB: ReadDb; SOURCE_ARTIFACTS: ReadBucket; BACKUPS: BackupBucket },
  startedAt: Date,
  now: () => Date = () => new Date(),
): Promise<Manifest> {
  const stamp = stampOf(startedAt)
  const first = await mirrorObjects(env.SOURCE_ARTIFACTS, env.BACKUPS)
  const dump = await dumpDatabase(env.SOURCE_DB)
  const key = `d1/${stamp}.sql`
  await env.BACKUPS.put(key, dump.sql, { httpMetadata: { contentType: 'application/sql; charset=utf-8' } })
  const second = await mirrorObjects(env.SOURCE_ARTIFACTS, env.BACKUPS, Math.max(0, MAX_COPIES_PER_RUN - first.copied))
  const manifest: Manifest = {
    stamp,
    startedAt: startedAt.toISOString(),
    finishedAt: now().toISOString(),
    d1: { key, bytes: new TextEncoder().encode(dump.sql).byteLength, tables: dump.tables },
    r2: {
      objects: second.objects.map(({ key, size, etag, httpMetadata }) => ({ key, size, etag, contentType: httpMetadata?.contentType })),
      copied: first.copied + second.copied,
      pending: second.pending,
    },
  }
  const json = { httpMetadata: { contentType: 'application/json' } }
  await env.BACKUPS.put(`manifests/${stamp}.json`, JSON.stringify(manifest, null, 2), json)
  const index = (await readJson<string[]>(env.BACKUPS, 'index.json')) ?? []
  if (!index.includes(stamp)) index.push(stamp)
  await env.BACKUPS.put('index.json', JSON.stringify(index), json)
  await env.BACKUPS.put('latest.json', JSON.stringify(manifest, null, 2), json)
  return manifest
}
