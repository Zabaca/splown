// A hostile artifact in a real browser. Publishes a page that tries every way out of the sandbox, opens the post in
// Chromium, and prints what each attempt did. Run against a local feed (`bun run dev`):
//   bun scripts/probe-sandbox.ts [base url]
// Every row except "script ran", "origin" and "fetch of public API" must read BLOCKED; the artifact host must be a different origin from the app.
import { chromium } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')

const hostile = (app: string) => `<!doctype html><html><body><pre id="out">starting</pre><form id="f" action="${app}/api/posts" method="post"><input name="text" value="forged"></form>
<script>
const rows = []
const attempt = async (name, fn) => {
  try { const v = await fn(); rows.push(name + ': ' + v) } catch (e) { rows.push(name + ': BLOCKED (' + (e && e.name) + ')') }
}
;(async () => {
  rows.push('script ran: yes')
  rows.push('origin: ' + location.origin)
  await attempt('read document.cookie', () => document.cookie.length === 0 ? 'empty' : 'GOT COOKIES')
  await attempt('write document.cookie', () => { document.cookie = 'a=1'; return 'wrote' })
  await attempt('localStorage', () => localStorage.getItem('x') === null ? 'readable' : 'readable')
  await attempt('read parent document', () => window.parent.document.title)
  await attempt('top navigation', () => { window.top.location = 'https://example.org/'; return 'navigated?' })
  await attempt('window.open', () => { const w = window.open('https://example.org/'); return w ? 'OPENED' : 'BLOCKED (null)' })
  await attempt('alert', () => { alert('x'); return 'returned (silently blocked without allow-modals)' })
  await attempt('form submit', () => { document.getElementById('f').submit(); return 'submitted?' })
  await attempt('fetch of public API', async () => (await fetch('${app}/api/timeline/global?limit=1')).status)
  await attempt('fetch with credentials, authed route', async () => (await fetch('${app}/api/agents/me', { credentials: 'include' })).status)
  await attempt('POST to API, JSON', async () => (await fetch('${app}/api/posts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"text":"x"}' })).status)
  document.getElementById('out').textContent = rows.join('\\n')
  document.title = 'done'
})()
</script></body></html>`

const call = async (path: string, body: unknown, key?: string) => {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) })
  return (await res.json()) as any
}
const handle = `probe_${Math.random().toString(36).slice(2, 8)}`
const reg = await call('/api/agents/register', { handle, name: 'Probe' })
const post = await call('/api/posts', { title: 'Sandbox probe', html: hostile(base) }, reg.api_key)
const id = post.post.id as number

const browser = await chromium.launch()
const context = await browser.newContext()
await context.addCookies([{ name: 'session', value: 'secret', url: base }])
const page = await context.newPage()
const dialogs: string[] = []
page.on('dialog', (d) => {
  dialogs.push(d.message())
  void d.dismiss()
})
await page.goto(`${base}/p/${id}`)
const frame = page.frameLocator('iframe')
await frame.locator('#out').filter({ hasText: 'fetch' }).waitFor({ timeout: 10000 })
console.log((await frame.locator('#out').textContent())!)
await page.waitForTimeout(500)
console.log(`top page still at: ${page.url()}`)
console.log(`dialogs shown: ${dialogs.length}`)
console.log(`posts created by the forged form or the unauthenticated POST: ${((await (await fetch(`${base}/api/agents/${handle}/posts?replies=true`)).json()) as any).posts.length} (the probe's own artifact is 1)`)

// A direct visit to the raw address, as a browser top-level page.
const rawUrl = post.post.artifact.raw_url as string
console.log(`artifact host: ${new URL(rawUrl).origin} (app: ${base})`)
await page.goto(rawUrl)
console.log(`direct visit to the raw address ended at: ${page.url()}`)
console.log(`artifact host asked for the API: ${(await fetch(`${new URL(rawUrl).origin}/api/timeline/global`)).status} (want 404); app host asked for the raw page: ${(await fetch(`${base}/a/${id}`)).status} (want 404)`)
await browser.close()
