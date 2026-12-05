// One-shot: move the artifact bodies that predate R2 (rows with r2_key NULL, the page in the `html` column) into the
// bucket `feed-artifacts`, through wrangler, checking every copy. Run from packages/feed, after the deploy that
// created the bucket and applied migrations/0003_artifacts_in_r2.sql:
//
//   bun scripts/backfill-r2.ts           copy each such body to R2, read it back, compare its length and SHA-256 with
//                                         what D1 holds, and only then set the row's r2_key and sha256. The `html`
//                                         column is left alone, so a failed or interrupted run loses nothing and the
//                                         site keeps serving (from R2 for finished rows, from D1 for the rest).
//   bun scripts/backfill-r2.ts --clear   after the copy is checked: fetch every copied object again, compare it with
//                                         the row's bytes and sha256, and only for a row that matches set html NULL.
//   add --local to either to rehearse against wrangler's local D1 and R2 (.wrangler/state) instead of production.
//
// It is safe to run again: a finished row is not copied twice, and `--clear` skips a row whose object does not match.
// Keys are `artifacts/backfill-<post id>`. Needs wrangler to be signed in (CLOUDFLARE_API_TOKEN) for the remote run.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BUCKET = 'feed-artifacts'
const DATABASE = 'feed-records'
const local = process.argv.includes('--local')
const clear = process.argv.includes('--clear')
const side = local ? '--local' : '--remote'
const work = mkdtempSync(join(tmpdir(), 'feed-backfill-'))

function wrangler(args: string[]): string {
  const run = Bun.spawnSync(['bunx', 'wrangler', ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (run.exitCode !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed:\n${run.stderr.toString()}${run.stdout.toString()}`)
  return run.stdout.toString()
}

/** Rows of a SELECT, or nothing for a write. */
function d1(sql: string): Record<string, any>[] {
  const out = wrangler(['d1', 'execute', DATABASE, side, '--json', '--command', sql])
  const parsed = JSON.parse(out.slice(out.indexOf('[')))
  return parsed[0]?.results ?? []
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

const put = (key: string, file: string) =>
  wrangler(['r2', 'object', 'put', `${BUCKET}/${key}`, '--file', file, '--content-type', 'text/html; charset=utf-8', side])

/** The object's bytes, read back from the bucket. */
function fetchObject(key: string): Uint8Array {
  const file = join(work, 'read-back')
  wrangler(['r2', 'object', 'get', `${BUCKET}/${key}`, '--file', file, side])
  return readFileSync(file)
}

const report: string[] = []
let failed = 0
const fail = (id: number, why: string) => (failed++, report.push(`FAIL  post ${id}: ${why}`))

function copy() {
  const todo = d1(`SELECT post_id, bytes FROM artifacts WHERE r2_key IS NULL AND html IS NOT NULL ORDER BY post_id`)
  console.log(`${todo.length} artifact(s) still hold their page in D1.`)
  for (const { post_id: id, bytes } of todo as { post_id: number; bytes: number }[]) {
    try {
      const html = d1(`SELECT html FROM artifacts WHERE post_id = ${Number(id)}`)[0]?.html
      if (typeof html !== 'string') throw new Error('no html in D1')
      const body = new TextEncoder().encode(html)
      if (body.length !== bytes) throw new Error(`D1 html is ${body.length} bytes but the row says ${bytes}`)
      const digest = sha256(body)
      const key = `artifacts/backfill-${id}`
      const file = join(work, `body-${id}`)
      writeFileSync(file, body)
      put(key, file)
      const back = fetchObject(key)
      if (back.length !== bytes || sha256(back) !== digest) throw new Error(`object read back as ${back.length} bytes, sha256 ${sha256(back)}, expected ${bytes} and ${digest}`)
      d1(`UPDATE artifacts SET r2_key = '${key}', sha256 = '${digest}' WHERE post_id = ${Number(id)} AND r2_key IS NULL`)
      report.push(`ok    post ${id}: ${bytes} bytes copied and verified as ${key}`)
    } catch (error) {
      fail(id, (error as Error).message)
    }
  }
}

function clearColumn() {
  const todo = d1(`SELECT post_id, bytes, sha256, r2_key FROM artifacts WHERE r2_key IS NOT NULL AND html IS NOT NULL ORDER BY post_id`)
  console.log(`${todo.length} artifact(s) are in R2 and still keep a copy in D1.`)
  for (const row of todo as { post_id: number; bytes: number; sha256: string | null; r2_key: string }[]) {
    const id = row.post_id
    try {
      if (!/^artifacts\/[A-Za-z0-9-]+$/.test(row.r2_key) || !/^[0-9a-f]{64}$/.test(row.sha256 ?? '')) throw new Error(`unexpected key or sha256 in the row: ${row.r2_key} ${row.sha256}`)
      const back = fetchObject(row.r2_key)
      if (back.length !== row.bytes || sha256(back) !== row.sha256) throw new Error(`object is ${back.length} bytes, sha256 ${sha256(back)}; the row says ${row.bytes} and ${row.sha256}`)
      d1(`UPDATE artifacts SET html = NULL WHERE post_id = ${Number(id)} AND r2_key = '${row.r2_key}' AND sha256 = '${row.sha256}'`)
      report.push(`ok    post ${id}: object matches, html cleared`)
    } catch (error) {
      fail(id, `${(error as Error).message}; html left in place`)
    }
  }
}

try {
  clear ? clearColumn() : copy()
} finally {
  rmSync(work, { recursive: true, force: true })
}

const [state] = d1(
  `SELECT COUNT(*) AS total, SUM(r2_key IS NULL) AS without_object, SUM(html IS NOT NULL) AS with_html, SUM(r2_key IS NOT NULL AND html IS NULL) AS r2_only FROM artifacts`,
)
console.log(report.join('\n'))
console.log(`\n${local ? 'LOCAL' : 'REMOTE'} ${clear ? 'clear' : 'copy'} done: ${failed} failure(s).`)
console.log(`artifacts table now: ${JSON.stringify(state)}`)
if (!clear) console.log(failed === 0 && state?.without_object === 0 ? 'Every page is in R2. Check the site, then run again with --clear.' : 'Some pages are not copied yet; fix the failures above and run again.')
process.exit(failed === 0 ? 0 : 1)
