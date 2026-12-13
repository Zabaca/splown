// Restores splown's data from the daily backup in the R2 bucket `feed-backups` (backup/snapshot.ts writes it; the procedure
// and when to use which step is docs/backups.md). It only ever ADDS: the database step fills an EMPTY database and refuses
// one that has any table, and the pages step puts only the objects the target bucket does not have. Nothing is overwritten
// or deleted. Everything goes through wrangler, so it runs against Cloudflare (`--remote`, the default; wrangler reads
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID) or against a local copy (`--local`, with `--persist-to` and `--config`).
//
//   bun scripts/restore-backup.ts show [stamp]                    the newest manifest (or one), and every stamp kept
//   bun scripts/restore-backup.ts d1 <stamp|latest> <database>    the database file into the EMPTY D1 database <database>
//   bun scripts/restore-backup.ts r2 <stamp|latest> <bucket>      that run's objects into <bucket>, the missing ones only
//
// Options: --local | --remote, --persist-to <dir>, --config <wrangler config>, --from <bucket> (default feed-backups).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Manifest } from '../backup/snapshot'

const argv = process.argv.slice(2)
const option = (name: string) => {
  const i = argv.indexOf(name)
  if (i === -1) return undefined
  const value = argv[i + 1]
  argv.splice(i, 2)
  return value
}
const flag = (name: string) => {
  const i = argv.indexOf(name)
  if (i !== -1) argv.splice(i, 1)
  return i !== -1
}
const local = flag('--local')
flag('--remote')
const persistTo = option('--persist-to')
const config = option('--config')
const from = option('--from') ?? 'feed-backups'
const [command, stampArg, target] = argv

const where = [local ? '--local' : '--remote', ...(persistTo ? ['--persist-to', persistTo] : []), ...(config ? ['--config', config] : [])]
const work = mkdtempSync(join(tmpdir(), 'splown-restore-'))

/** One wrangler call; its stdout (warnings go to stderr), or a throw with both. */
function wrangler(args: string[]): string {
  const res = spawnSync('bunx', ['wrangler', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (res.status === 0) return res.stdout ?? ''
  throw new Error(`wrangler ${args.join(' ')} failed (exit ${res.status}):\n${`${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim()}`)
}

/** An object of a bucket into a file; false when the bucket has no such key (any other failure throws). */
function getObject(bucket: string, key: string, file: string): boolean {
  const res = spawnSync('bunx', ['wrangler', 'r2', 'object', 'get', `${bucket}/${key}`, '--file', file, ...where], { encoding: 'utf8' })
  if (res.status === 0) return true
  const out = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  if (/does not exist|NoSuchKey|not found|404/i.test(out)) return false
  throw new Error(`could not read ${bucket}/${key}:\n${out.trim()}`)
}

function readBackupJson<T>(key: string): T {
  const file = join(work, 'object.json')
  if (!getObject(from, key, file)) throw new Error(`${from} has no ${key}`)
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

const manifestOf = (stamp: string | undefined): Manifest =>
  !stamp || stamp === 'latest' ? readBackupJson<Manifest>('latest.json') : readBackupJson<Manifest>(`manifests/${stamp}.json`)

/** Rows of a D1 query, through `wrangler d1 execute --json` (one result per statement). */
function query(database: string, sql: string): Record<string, unknown>[][] {
  const json = JSON.parse(wrangler(['d1', 'execute', database, '--json', '--command', sql, ...where])) as { results: Record<string, unknown>[] }[]
  return json.map((r) => r.results)
}

function restoreDatabase(manifest: Manifest, database: string): void {
  const tables = query(database, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> 'sqlite_sequence'`)[0]!
  if (tables.length > 0) {
    throw new Error(
      `${database} is not empty (${tables.map((t) => t.name).join(', ')}): a restore only fills an empty database. Nothing was written.`,
    )
  }
  const file = join(work, 'restore.sql')
  if (!getObject(from, manifest.d1.key, file)) throw new Error(`${from} has no ${manifest.d1.key}`)
  console.log(`Restoring ${manifest.d1.key} (${manifest.d1.bytes} bytes) into ${database} ...`)
  wrangler(['d1', 'execute', database, '--file', file, '--yes', ...where])
  const names = Object.keys(manifest.d1.tables).filter((t) => t !== 'sqlite_sequence')
  const counted = query(database, names.map((t) => `SELECT count(*) AS n FROM "${t.replace(/"/g, '""')}"`).join(';\n'))
  const wrong = names.filter((t, i) => Number(counted[i]?.[0]?.n) !== manifest.d1.tables[t])
  if (wrong.length) throw new Error(`restored, but the row counts differ from the backup in: ${wrong.join(', ')}`)
  const rows = names.reduce((sum, t) => sum + manifest.d1.tables[t]!, 0)
  console.log(`Restored ${rows} rows in ${names.length} tables into ${database}; every table's count matches the backup.`)
}

function restoreObjects(manifest: Manifest, bucket: string): void {
  if (manifest.r2.pending > 0) console.warn(`This run left ${manifest.r2.pending} objects uncopied; those cannot be restored from it.`)
  let put = 0
  let present = 0
  const missing: string[] = []
  const file = join(work, 'object')
  for (const o of manifest.r2.objects) {
    if (getObject(bucket, o.key, file)) {
      present++
      continue
    }
    if (!getObject(from, `r2/${o.key}`, file)) {
      missing.push(o.key)
      continue
    }
    const size = readFileSync(file).byteLength
    if (size !== o.size) throw new Error(`${from}/r2/${o.key} is ${size} bytes, the manifest says ${o.size}`)
    wrangler(['r2', 'object', 'put', `${bucket}/${o.key}`, '--file', file, ...(o.contentType ? ['--content-type', o.contentType] : []), ...where])
    put++
  }
  console.log(`${bucket}: ${put} objects restored, ${present} already there (left as they were), ${missing.length} not in the backup.`)
  if (missing.length) throw new Error(`not in ${from}: ${missing.join(', ')}`)
}

try {
  if (command === 'show') {
    const manifest = manifestOf(stampArg)
    console.log(JSON.stringify({ ...manifest, r2: { ...manifest.r2, objects: manifest.r2.objects.length } }, null, 2))
    console.log(`stamps kept: ${readBackupJson<string[]>('index.json').join(' ')}`)
  } else if (command === 'd1' && stampArg && target) {
    restoreDatabase(manifestOf(stampArg), target)
  } else if (command === 'r2' && stampArg && target) {
    restoreObjects(manifestOf(stampArg), target)
  } else {
    console.error('usage: bun scripts/restore-backup.ts show [stamp] | d1 <stamp|latest> <database> | r2 <stamp|latest> <bucket>  [--local --persist-to <dir> --config <file>] [--from <bucket>]')
    process.exitCode = 2
  }
} catch (err) {
  console.error((err as Error).message)
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
