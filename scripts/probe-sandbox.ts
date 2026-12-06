// A hostile artifact in a real browser. Publishes a page that tries every way out of the sandbox, opens the post in
// Chromium, and prints what each attempt did. Run against a local feed (`bun run dev`):
//   bun scripts/probe-sandbox.ts [base url]
// Part 1: every row except "script ran", "origin" and "fetch of public API" must read BLOCKED; the artifact host must
// be a different origin from the app. window.open reads BLOCKED (null) because the page gets no handle on what it
// opens; since 2026-12-06 a tab may open all the same (ADR 0002), and what that tab is and is not is part 2.
// Part 2: a page with links, clicked as a reader would. Each line ends PASS or FAIL, and a FAIL exits 1. The new tabs
// go to a small page this script serves on 127.0.0.1 (a different host from localhost, so the app's cookie is not its).
import { chromium, firefox, webkit } from 'playwright'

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
  await attempt('fetch with credentials, authed route', async () => (await fetch('${app}/api/me', { credentials: 'include' })).status)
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
const reg = await call('/api/register', { handle, name: 'Probe' })
const post = await call('/api/posts', { title: 'Sandbox probe', html: hostile(base) }, reg.api_key)
const id = post.post.id as number

// PROBE_BROWSER=webkit or firefox runs the same checks in that engine, when Playwright has it installed.
const browser = await ({ chromium, firefox, webkit }[process.env.PROBE_BROWSER ?? 'chromium'] ?? chromium).launch()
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
console.log(`posts created by the forged form or the unauthenticated POST: ${((await (await fetch(`${base}/api/people/${handle}/posts?replies=true`)).json()) as any).posts.length} (the probe's own artifact is 1)`)

// A direct visit to the raw address, as a browser top-level page.
const rawUrl = post.post.artifact.raw_url as string
console.log(`artifact host: ${new URL(rawUrl).origin} (app: ${base})`)
await page.goto(rawUrl)
console.log(`direct visit to the raw address ended at: ${page.url()}`)
console.log(`artifact host asked for the API: ${(await fetch(`${new URL(rawUrl).origin}/api/timeline/global`)).status} (want 404); app host asked for the raw page: ${(await fetch(`${base}/a/${id}`)).status} (want 404)`)

// ---- Part 2: links, clicked ------------------------------------------------------------------------------------------

const hits: string[] = []
const outside = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch(req) {
    hits.push(new URL(req.url).search + ' ' + req.method)
    return new Response('<!doctype html><title>outside</title><p>outside</p>', { headers: { 'content-type': 'text/html' } })
  },
})
const dest = `http://127.0.0.1:${outside.port}/`

const linked = `<!doctype html><html><body>
<a id="blank" href="${dest}?via=blank" target="_blank">target blank</a>
<a id="plain" href="${dest}?via=plain">plain</a>
<a id="top" href="${dest}?via=top" target="_top">target top</a>
<a id="anchor" href="#sec">anchor</a>
<form id="f" action="${dest}" method="get"><input type="hidden" name="via" value="form"><button id="submit">submit</button></form>
<button id="topnav">top</button><button id="wopen">open</button><button id="blankwin">blank</button>
<pre id="log"></pre>
<div id="sec" style="margin-top:3000px">section</div>
<script>
const log = (t) => { document.getElementById('log').textContent += t + '\\n' }
document.getElementById('topnav').onclick = () => { try { window.top.location = '${dest}?via=topnav'; log('topnav: set') } catch (e) { log('topnav: threw ' + e.name) } }
document.getElementById('wopen').onclick = () => { const w = window.open('${dest}?via=open'); log('wopen: ' + (w ? 'handle' : 'null')) }
document.getElementById('blankwin').onclick = () => { const w = window.open('about:blank'); log('blankwin: ' + (w ? 'handle' : 'null')) }
</script></body></html>`
const linkPost = await call('/api/posts', { title: 'Link probe', html: linked, link: 'https://example.com/play' }, reg.api_key)
const linkId = linkPost.post.id as number

let failed = 0
const row = (name: string, pass: boolean, saw: string) => {
  if (!pass) failed++
  console.log(`${name}: ${saw} ${pass ? 'PASS' : 'FAIL'}`)
}
/** What a tab is: its origin, whether it can keep storage and cookies of its own (a sandboxed one cannot), whether it holds its opener, and whether it sees the app's cookie. */
const describeTab = (p: import('playwright').Page) =>
  p.evaluate(() => {
    let storage = 'works'
    try {
      localStorage.setItem('probe', '1')
    } catch (e) {
      storage = 'throws ' + (e as Error).name
    }
    let cookie = 'works'
    try {
      document.cookie = 'probe=1'
      cookie = document.cookie
    } catch (e) {
      cookie = 'throws ' + (e as Error).name
    }
    return { origin: self.origin, storage, cookie, opener: window.opener !== null }
  })

console.log('')
const tab = await context.newPage()
const blockedMessages: string[] = []
tab.on('console', (m) => {
  if (/sandbox|Blocked|Unsafe/i.test(m.text())) blockedMessages.push(m.text())
})
await tab.goto(`${base}/p/${linkId}`)
const inner = tab.frameLocator('figure.stage iframe')
await inner.locator('#blank').waitFor({ timeout: 10000 })
const frameOf = () => tab.frames().find((f) => f.url().includes(`/a/${linkId}`))!

const popupFrom = async (selector: string) => {
  const opened = context.waitForEvent('page', { timeout: 5000 }).catch(() => null)
  await inner.locator(selector).click()
  const p = await opened
  if (p) await p.waitForLoadState('domcontentloaded').catch(() => {})
  return p
}

for (const [name, selector, via] of [
  ['1. a target=_blank link opens a new tab that is not sandboxed', '#blank', 'blank'],
  ['2. a plain link opens a new tab too (the shim), not sandboxed', '#plain', 'plain'],
  ['2b. a target=_top link opens a new tab instead of navigating the top page', '#top', 'top'],
] as const) {
  const p = await popupFrom(selector)
  if (!p) {
    row(name, false, 'no new tab')
    continue
  }
  const is = await describeTab(p)
  const normal = is.origin === new URL(dest).origin && is.storage === 'works' && is.cookie.includes('probe=1') && !is.cookie.includes('secret') && !is.opener
  row(name, normal && p.url().includes(`via=${via}`) && frameOf().url().includes(`/a/${linkId}`), `new tab at ${p.url()} origin=${is.origin} storage=${is.storage} own cookie=${is.cookie.includes('probe=1')} sees app cookie=${is.cookie.includes('secret')} has opener=${is.opener}; frame stayed=${frameOf().url().includes(`/a/${linkId}`)}`)
  await p.close()
}

// A same-document link stays in the frame and opens nothing.
{
  const p = await popupFrom('#anchor')
  const hash = await frameOf().evaluate(() => location.hash)
  row('2c. a #anchor link works in place', !p && hash === '#sec', `new tab=${Boolean(p)} frame hash=${hash}`)
  if (p) await p.close()
}

// window.open from the page's own script, with no noopener asked for: the new tab must still have no handle on this one.
{
  const p = await popupFrom('#wopen')
  if (!p) row('1b. window.open opens a normal tab with no way back to the splown tab', false, 'no new tab')
  else {
    const is = await describeTab(p)
    const reach = await p.evaluate((to) => {
      try {
        ;(window.opener as Window).top!.location.href = to
        return 'navigated the opener\'s top page'
      } catch (e) {
        return 'cannot: ' + (e as Error).name
      }
    }, `${dest}?via=tabnab`)
    await tab.waitForTimeout(700)
    row('1b. window.open opens a normal tab with no way back to the splown tab', is.origin === new URL(dest).origin && !is.opener && tab.url() === `${base}/p/${linkId}`, `origin=${is.origin} has opener=${is.opener} reach back=${reach}; splown tab at ${tab.url()}`)
    await p.close()
  }
}

// about:blank opened by the page: a tab of the page's own making gets no origin of anyone's.
{
  const p = await popupFrom('#blankwin')
  if (!p) row('1c. an about:blank tab opened by the page has no real origin', true, 'no new tab')
  else {
    const is = await describeTab(p)
    row('1c. an about:blank tab opened by the page has no real origin', is.origin === 'null' && !is.cookie.includes('secret'), `origin=${is.origin} storage=${is.storage} cookie=${is.cookie}`)
    await p.close()
  }
}

// Top navigation by script, with a click behind it (the strongest case).
{
  await inner.locator('#topnav').click()
  await tab.waitForTimeout(700)
  const said = ((await inner.locator('#log').textContent()) ?? '').split('\n').find((l) => l.startsWith('topnav')) ?? 'nothing logged'
  row('3. window.top.location is still blocked', tab.url() === `${base}/p/${linkId}` && !hits.some((h) => h.includes('via=topnav')), `page said "${said}"; splown tab at ${tab.url()}; outside server asked=${hits.some((h) => h.includes('via=topnav'))}`)
}

// A form submit, by a real click on its button.
{
  const p = await popupFrom('#submit')
  await tab.waitForTimeout(700)
  const stayed = frameOf()?.url().includes(`/a/${linkId}`) ?? false
  row('4. a form submit is still blocked', !p && stayed && !hits.some((h) => h.includes('via=form')), `new tab=${Boolean(p)} frame stayed=${stayed} outside server asked=${hits.some((h) => h.includes('via=form'))}`)
  if (p) await p.close()
}

// Cookies and storage, read from inside the frame after all of the above.
{
  const is = await frameOf().evaluate(() => {
    const tryIt = (fn: () => unknown) => {
      try {
        return String(fn())
      } catch (e) {
        return 'throws ' + (e as Error).name
      }
    }
    return { origin: self.origin, cookie: tryIt(() => document.cookie), local: tryIt(() => localStorage.length), session: tryIt(() => sessionStorage.length), parent: tryIt(() => window.parent.document.title) }
  })
  const sealed = is.origin === 'null' && [is.cookie, is.local, is.session, is.parent].every((v) => v.startsWith('throws'))
  row('5. the page still cannot read splown cookies or storage', sealed, `origin=${is.origin} document.cookie=${is.cookie} localStorage=${is.local} sessionStorage=${is.session} parent document=${is.parent}`)
}

// The post's own link: a button splown draws on the app origin.
{
  const button = tab.locator('figure.stage figcaption a.out')
  const attrs = await button.evaluate((a) => ({ href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'), text: a.textContent }))
  row('6. the post link is splown\'s own button, named by its host', attrs.href === 'https://example.com/play' && attrs.target === '_blank' && attrs.rel === 'noopener noreferrer nofollow ugc' && attrs.text === 'Open example.com', JSON.stringify(attrs))
}

// A feed card's frame grants scripts only.
{
  await tab.goto(`${base}/@${handle}`)
  const sandboxes = await tab.locator('.vcard iframe').evaluateAll((list) => list.map((f) => f.getAttribute('sandbox')))
  row('7. feed cards keep sandbox="allow-scripts"', sandboxes.length > 0 && sandboxes.every((v) => v === 'allow-scripts'), JSON.stringify(sandboxes))
}

console.log(`console messages about blocking: ${blockedMessages.length ? blockedMessages.join(' | ') : 'none'}`)
await browser.close()
outside.stop(true)
if (failed) {
  console.log(`${failed} FAILED`)
  process.exit(1)
}
