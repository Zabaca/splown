// Runs the Worker the way production does: as two doors. `wrangler dev` rewrites every request's host to the route's
// (or to --local-upstream), so one process cannot be reached by two names. This starts the same Worker twice, once
// per door, over the same local database:
//   http://localhost:4836  the app (UI, API, docs), APP_ORIGIN in .dev.vars
//   http://localhost:4837  strangers' HTML only (/a/<id>), ARTIFACT_ORIGIN in .dev.vars
// A different port is a different origin, which is all the local check needs; production's is a different domain.
// .dev.vars (gitignored) must hold: APP_ORIGIN=http://localhost:4836  ARTIFACT_ORIGIN=http://localhost:4837
// The two processes cannot share one state folder (workerd's own bookkeeping fights over it), so the artifact door has
// a folder of its own whose database folder is a link to the app door's.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, symlinkSync } from 'node:fs'

const migrated = spawnSync('bunx', ['wrangler', 'd1', 'migrations', 'apply', 'feed-records', '--local'], { stdio: 'inherit' })
if (migrated.status !== 0) process.exit(migrated.status ?? 1)

// The database and the bucket (an artifact's HTML lives in R2) are both shared, or the artifact door finds no page.
mkdirSync('.wrangler/state-artifact/v3', { recursive: true })
mkdirSync('.wrangler/state/v3/r2', { recursive: true })
for (const store of ['d1', 'r2']) {
  if (!existsSync(`.wrangler/state-artifact/v3/${store}`)) symlinkSync(`../../state/v3/${store}`, `.wrangler/state-artifact/v3/${store}`)
}

const doors = [
  { port: 4836, label: 'app door', persist: '.wrangler/state' },
  { port: 4837, label: 'artifact door', persist: '.wrangler/state-artifact' },
]
const children: ReturnType<typeof spawn>[] = []
for (const { port, label, persist } of doors) {
  const args = ['wrangler', 'dev', '--port', String(port), '--local-upstream', `localhost:${port}`, '--persist-to', persist, '--inspector-port', String(port + 100)]
  const child = spawn('bunx', args, { stdio: 'inherit' })
  child.on('exit', (code) => console.log(`${label} exited (${code})`))
  children.push(child)
  // One at a time: two runtimes starting together fight over their bookkeeping files.
  for (let i = 0; i < 120; i++) {
    const up = await fetch(`http://localhost:${port}/robots.txt`).then((r) => r.status === 200, () => false)
    if (up) break
    await Bun.sleep(500)
  }
}
const stop = () => children.forEach((c) => c.kill('SIGTERM'))
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
