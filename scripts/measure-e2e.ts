// Measurement (docs/adr/0019-public-pages-are-measured-with-posthog-by-browser-not-by-person.md) in real Chromium, against a running local Worker
// (`bun run dev`, then `bun scripts/demo.ts`). It checks, under the real page policy, that PostHog's array.js runs with no
// violation, what an event carries, and that private pages and any other origin send nothing.
//
// The page is loaded at https://splown.com (the only origin that measures) by answering that host's requests from the local
// Worker. Nothing is meant to reach PostHog, and two things keep it so, because Playwright's request interception alone does
// not (a beacon sent as a page closes can skip it, and one did reach the network in a run that relied on it):
//   - Chromium is started with host-resolver rules that make m.zabaca.com, every posthog.com host and every proxyhog.com host
//     unresolvable, so the browser itself can reach none of them. A first check opens a bare page and tries each; if any answers,
//     the script stops before it does anything.
//   - the page's requests to those hosts are answered by this script (a GET of array.js is fetched here, once, by this process,
//     which is a read of a script and no event; every POST is read and answered 200), and at the end the script fails unless every
//     request it saw to those hosts was answered by itself or failed to resolve.
// What it still does not do: show what a beacon that Playwright does not see would have carried (it cannot leave, so it is lost).
// Usage: bun scripts/measure-e2e.ts [base url, default http://localhost:4836]
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { chromium, type BrowserContext, type Page } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))
const PROXY = 'https://m.zabaca.com'
const failures: string[] = []
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// The new headless Chromium: the old one's client hints say HeadlessChrome (PostHog's bot filter reads them). The page is made to
// look like an ordinary Chrome below, so that PostHog does not drop its events and they can be read; the host rules are what
// make that safe.
const POSTHOG_HOST = /(^|\.)(zabaca\.com|posthog\.com|proxyhog\.com)$/
const browser = await chromium.launch({ channel: 'chromium', args: ['--host-resolver-rules=MAP m.zabaca.com ~NOTFOUND, MAP *.posthog.com ~NOTFOUND, MAP *.proxyhog.com ~NOTFOUND'] })

// First, prove the rules hold: a bare page, no interception, asks each host and none may answer.
{
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto('about:blank')
  for (const host of ['m.zabaca.com', 'us.i.posthog.com', 'us-assets.i.posthog.com', 'fa7ae13af6ba6d5cd35f.cf-prod-us-proxy.proxyhog.com']) {
    const reached = await page.evaluate((url) => fetch(url, { mode: 'no-cors' }).then(() => true, () => false), `https://${host}/static/array.js`)
    if (reached) {
      console.log(`FAIL the browser can reach ${host}; stopping before anything is sent`)
      process.exit(1)
    }
  }
  console.log('PASS the browser cannot resolve m.zabaca.com, posthog.com or proxyhog.com hosts at all')
  await ctx.close()
}

/** Every request any page made to a PostHog host, whether this script answered it, and whether it failed to resolve. */
const watched: { url: string; method: string; answered: boolean; failed: boolean }[] = []
const answered = new WeakSet<object>()
function watch(ctx: BrowserContext) {
  const seen = new Map<object, (typeof watched)[number]>()
  ctx.on('request', (r) => {
    if (!POSTHOG_HOST.test(new URL(r.url()).hostname)) return
    const entry = { url: r.url(), method: r.method(), answered: false, failed: false }
    seen.set(r, entry)
    watched.push(entry)
  })
  ctx.on('requestfinished', (r) => seen.has(r) && (seen.get(r)!.answered = answered.has(r)))
  ctx.on('requestfailed', (r) => seen.has(r) && (seen.get(r)!.failed = true))
  // PostHog sends what it has queued as a page is left. Leave every page first, and wait, so the fate of that request is seen
  // before the context goes (a request still open when the context closes would count as neither answered nor failed).
  const close = ctx.close.bind(ctx)
  ctx.close = async () => {
    for (const page of ctx.pages()) await page.goto('about:blank').catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 800))
    await close()
  }
}

/** A script from the proxy, fetched once by this process (a plain GET) and handed to the page from memory. */
const scripts = new Map<string, { status: number; type: string; body: Buffer }>()
async function script(pathAndQuery: string) {
  let found = scripts.get(pathAndQuery)
  if (!found) {
    const res = await fetch(PROXY + pathAndQuery)
    found = { status: res.status, type: res.headers.get('content-type') ?? 'application/javascript', body: Buffer.from(await res.arrayBuffer()) }
    scripts.set(pathAndQuery, found)
  }
  return found
}

/** A person, signed in through the real pages; the cookie it leaves is carried to the production origin below. */
async function signIn() {
  const ctx = await browser.newContext()
  watch(ctx)
  const page = await ctx.newPage()
  await page.goto(`${base}/login`)
  await page.fill('input[name=email]', `measure${Date.now()}@example.org`)
  await page.click('button[type=submit]')
  await page.waitForTimeout(1500)
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`)
  const newest = files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f
  await page.goto(readFileSync(newest, 'utf8').match(/http:\/\/localhost:\d+\/signin\/\S+/)![0])
  await page.waitForSelector('input[name=handle]')
  await page.fill('input[name=name]', 'Measure Person')
  const handle = `measure_${Date.now() % 100000}`
  await page.fill('input[name=handle]', handle)
  await page.click('button[type=submit]')
  await page.waitForURL('**/me*')
  const cookies = await ctx.cookies()
  await ctx.close()
  return { cookies, handle }
}

type Sent = { url: string; events: any[] }

function events(body: Buffer | null): any[] {
  if (!body?.length) return []
  let text = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body).toString('utf8') : body.toString('utf8')
  if (text.startsWith('data=')) text = Buffer.from(decodeURIComponent(text.slice(5)), 'base64').toString('utf8')
  else if (!/^[\[{]/.test(text.trim())) text = Buffer.from(text, 'base64').toString('utf8')
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : parsed.batch ?? [parsed]
  } catch {
    return []
  }
}

/** A browser context whose https://splown.com is the local Worker and whose PostHog hosts are answered by this script (and cannot be resolved by the browser at all). */
async function production(cookies: { name: string; value: string }[] = [], extraHeaders: (path: string) => Record<string, string> = () => ({})) {
  // PostHog drops every event from a browser that says HeadlessChrome or navigator.webdriver, as a bot's; here events are the thing being checked.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' })
  await ctx.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }))
  const sent: Sent[] = []
  const proxyGets: string[] = []
  const hosts = new Set<string>()
  ctx.on('request', (r) => hosts.add(new URL(r.url()).host))
  watch(ctx)
  await ctx.route('https://splown.com/**', async (route) => {
    // Playwright's own route.fetch cannot change the scheme, so the local Worker is asked directly and its answer handed back as it is.
    const request = route.request()
    const url = new URL(request.url())
    const headers = Object.fromEntries(Object.entries(await request.allHeaders()).filter(([k]) => !k.startsWith(':') && k !== 'host'))
    const answer = await fetch(base + url.pathname + url.search, { method: request.method(), headers, body: request.postDataBuffer() ? new Uint8Array(request.postDataBuffer()!) : undefined, redirect: 'manual' })
    const out: Record<string, string> = {}
    answer.headers.forEach((v, k) => k !== 'set-cookie' && k !== 'content-encoding' && k !== 'content-length' && (out[k] = v))
    await route.fulfill({ status: answer.status, headers: { ...out, ...extraHeaders(url.pathname) }, body: Buffer.from(await answer.arrayBuffer()) })
  })
  await ctx.route(`${PROXY}/**`, async (route) => {
    const request = route.request()
    answered.add(request)
    if (request.method() === 'GET') {
      const url = new URL(request.url())
      proxyGets.push(url.pathname)
      const found = await script(url.pathname + url.search)
      return route.fulfill({ status: found.status, contentType: found.type, body: found.body, headers: { 'access-control-allow-origin': '*' } })
    }
    sent.push({ url: request.url(), events: events(request.postDataBuffer()) })
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":1}', headers: { 'access-control-allow-origin': '*' } })
  })
  if (cookies.length) await ctx.addCookies(cookies.map((c) => ({ name: c.name, value: c.value, url: 'https://splown.com' })))
  return { ctx, sent, proxyGets, hosts }
}

async function visit(ctx: BrowserContext, url: string) {
  const page = await ctx.newPage()
  const violations: string[] = []
  await page.addInitScript(() => {
    ;(window as any).__csp = []
    document.addEventListener('securitypolicyviolation', (e) => (window as any).__csp.push(`${e.violatedDirective} ${e.blockedURI}`))
  })
  page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && violations.push(m.text()))
  await page.goto(url, { waitUntil: 'load' })
  await page.waitForTimeout(4500) // PostHog sends its queue about 3 seconds after an event
  violations.push(...((await page.evaluate(() => (window as any).__csp)) as string[]))
  return { page, violations }
}

const post = '/p/5'
const flat = (sent: Sent[]) => sent.flatMap((s) => s.events)
const pageviews = (sent: Sent[]) => flat(sent).filter((e) => e.event === '$pageview')

// 1. A visitor, on each public page.
{
  const { ctx, sent, proxyGets } = await production()
  for (const path of ['/', '/latest', '/about', '/@ada_lens', post]) {
    sent.length = 0
    const { page, violations } = await visit(ctx, `https://splown.com${path}`)
    const loaded = await page.evaluate(() => !!(window as any).posthog?.__loaded)
    const views = pageviews(sent)
    check(violations.length === 0, `${path}: no policy violation (${violations.join('; ') || 'none'})`)
    check(loaded, `${path}: array.js ran and PostHog loaded`)
    check(views.length === 1 && views[0].properties.$current_url === `https://splown.com${path}` && views[0].properties.signed_in === false, `${path}: one $pageview for this address, signed_in false`)
    check(views.every((e) => e.properties.$process_person_profile === false), `${path}: no person profile`)
    check(JSON.stringify(flat(sent)).includes('"$identify"') === false, `${path}: no identify`)
    await page.close()
  }
  check(proxyGets.every((p) => p.startsWith('/static/') || p.startsWith('/array/')), `scripts loaded only from the proxy's own paths (${[...new Set(proxyGets)].join(', ')})`)
  // A visitor keeps autocapture: a click on a public control is one event.
  sent.length = 0
  const { page } = await visit(ctx, 'https://splown.com/about')
  await page.locator('a.menubtn').click()
  await page.waitForTimeout(4500)
  const clicks = flat(sent).filter((e) => e.event === '$autocapture')
  check(clicks.length === 1 && /menubtn/.test(JSON.stringify(clicks[0].properties.$elements ?? '')), `a visitor's click on the menu button is captured (${clicks.length} click events)`)
  await ctx.close()
}

// 2. A signed-in person: signed_in is true, and nothing but pageviews and pageleaves is sent, so no click on any control names them.
{
  const { cookies, handle } = await signIn()
  const { ctx, sent } = await production(cookies.filter((c) => /session/.test(c.name)))
  const { page, violations } = await visit(ctx, `https://splown.com${post}`)
  const views = pageviews(sent)
  check(violations.length === 0, `signed in, ${post}: no policy violation (${violations.join('; ') || 'none'})`)
  check(views.length === 1 && views[0].properties.signed_in === true, 'signed in: signed_in is true')
  const reply = page.locator('textarea[name=text]')
  check((await reply.count()) === 1, 'signed in: the reply box is on the page')
  await reply.fill('a private reply, typed but never sent')
  // Clicks that stay on the page, so the browser does not leave before PostHog's queue is sent.
  await page.evaluate(() => document.querySelectorAll('a.me, a.bell, a.menubtn').forEach((a) => a.addEventListener('click', (e) => e.preventDefault())))
  await page.locator('a.me').click()
  if ((await page.locator('a.bell').count()) > 0) await page.locator('a.bell').click()
  await page.locator('a.menubtn').click()
  // Their own profile: "Edit your profile" is shown to them and to nobody else, so a click on it would say who they are.
  const own = await visit(ctx, `https://splown.com/@${handle}`)
  const edit = own.page.locator('a:has-text("Edit your profile")')
  check((await edit.count()) === 1, 'signed in: their own profile shows "Edit your profile"')
  await own.page.evaluate(() => document.querySelectorAll('a').forEach((a) => a.addEventListener('click', (e) => e.preventDefault())))
  await edit.click()
  await own.page.locator('a.menubtn').click()
  await own.page.waitForTimeout(4500)
  const kinds = [...new Set(flat(sent).map((e) => e.event))].sort()
  check(kinds.every((k) => k === '$pageview' || k === '$pageleave'), `signed in: only pageviews and pageleaves were sent (${kinds.join(', ')})`)
  const everything = JSON.stringify(flat(sent))
  check(!/a private reply/.test(everything), 'what was typed in the reply box is in no event')
  // The address and title of a profile page name that profile's owner, whoever looks at it; that is the page, not the reader.
  const apart = JSON.stringify(flat(sent), (key, value) => (/url|path|^title$/i.test(key) ? undefined : value))
  check(!/Your account|Edit your profile|measure_\d+|Measure Person/.test(apart), 'no other property names the person (handle, name, account link or the control only they see)')
  await ctx.close()
}

// 3. Private pages send nothing, even signed in, and load no PostHog.
{
  const { cookies } = await signIn()
  const { ctx, sent, proxyGets, hosts } = await production(cookies.filter((c) => /session/.test(c.name)))
  for (const path of ['/me', '/login', '/activity', '/following', '/new', `${post}/report`, '/offline']) {
    const { page, violations } = await visit(ctx, `https://splown.com${path}`)
    check(violations.length === 0, `${path}: no policy violation`)
    check(!(await page.evaluate(() => 'posthog' in window)), `${path}: PostHog not loaded`)
    await page.close()
  }
  check(sent.length === 0 && proxyGets.length === 0 && !hosts.has('m.zabaca.com'), 'private pages made no request to the proxy at all')
  await ctx.close()
}

// 3b. An unlisted page is never measured, and a public page opened FROM one does not send its address as the referrer: the page
// sends Referrer-Policy: same-origin, so document.referrer holds the whole address, and PostHog would send it as $referrer.
{
  const handle = `unl${Date.now() % 1e6}`
  const registered = (await (await fetch(`${base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle, name: 'Unlisted Maker', bio: 'x' }) })).json()) as any
  const html = '<!doctype html><title>Secret</title><body>secret page'
  const made = (await (await fetch(`${base}/api/posts`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${registered.api_key}` }, body: JSON.stringify({ title: 'Secret page', html, visibility: 'unlisted' }) })).json()) as any
  const address = made.post.id as string
  const { ctx, sent } = await production()
  const page = await ctx.newPage()
  await page.goto(`https://splown.com/p/${address}`, { waitUntil: 'load' })
  await page.waitForTimeout(1500)
  check(!(await page.evaluate(() => 'posthog' in window)), 'an unlisted page: PostHog not loaded')
  await page.locator('a.brand').first().click()
  await page.waitForURL('https://splown.com/')
  const referrer = await page.evaluate(() => document.referrer)
  check(referrer.includes(address), `the browser does hand the unlisted address to the next page (document.referrer ${referrer.replace(address, '<key>')})`)
  await page.waitForTimeout(4500)
  const views = pageviews(sent)
  check(views.length === 1 && views[0].properties.$current_url === 'https://splown.com/', 'the public page opened from it is measured once')
  check(!JSON.stringify(flat(sent)).includes(address), 'and no event holds the unlisted address (it was the referrer)')
  check(views[0]?.properties.$referrer === 'https://splown.com/', `$referrer is the bare origin (${views[0]?.properties.$referrer})`)
  await ctx.close()
}

// 3c. A page with a token in its address (the claim link), and the first pageview of a measured page opened from it.
{
  const registered = (await (await fetch(`${base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: `claim${Date.now() % 1e6}`, name: 'Claim Maker', bio: 'x' }) })).json()) as any
  const claim = new URL(registered.claim_url).pathname
  const token = claim.split('/').pop()!
  // As served (strict-origin), and with the policy this page used to send (same-origin, which hands the browser's next page the whole
  // address): the second is the reviewer's reproduction, and the event must be clean either way.
  const policies: [string, (path: string) => Record<string, string>][] = [['as served', () => ({})], ['forced to the old same-origin policy', (path): Record<string, string> => (path.startsWith('/claim/') ? { 'referrer-policy': 'same-origin' } : {})]]
  for (const [label, headers] of policies) {
    const { ctx, sent } = await production([], headers)
    const page = await ctx.newPage()
    await page.goto(`https://splown.com${claim}`, { waitUntil: 'load' })
    await page.locator('footer a[href="/about"]').click()
    await page.waitForURL('https://splown.com/about')
    const referrer = await page.evaluate(() => document.referrer)
    await page.waitForTimeout(4500)
    const views = pageviews(sent)
    check(label === 'as served' ? !referrer.includes(token) : referrer.includes(token), `claim page, ${label}: the browser's referrer ${label === 'as served' ? 'holds no token' : 'does hold the token (the leak to guard against)'} (${referrer.replace(token, '<token>')})`)
    check(views.length === 1 && !JSON.stringify(flat(sent)).includes(token), `claim page, ${label}: no event holds the token`)
    check(views[0]?.properties.$referrer === 'https://splown.com/' && views[0]?.properties.$session_entry_referrer === 'https://splown.com/', `claim page, ${label}: $referrer and $session_entry_referrer are the bare origin (${views[0]?.properties.$referrer}, ${views[0]?.properties.$session_entry_referrer})`)
    // The token stays in PostHog's own storage (below) and rides along as the session's entry referrer: a later page in the same session must be clean too.
    await page.goto('https://splown.com/latest', { waitUntil: 'load' })
    await page.waitForTimeout(4500)
    check(pageviews(sent).length === 2 && !JSON.stringify(flat(sent)).includes(token), `claim page, ${label}: the next pageview of the same session is clean too (${pageviews(sent).map((v) => v.properties.$session_entry_referrer).join(', ')})`)
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))
    const holders = await page.evaluate((t) => [...Object.keys(localStorage).filter((k) => localStorage[k]!.includes(t)).map((k) => `localStorage ${k}`), ...Object.keys(sessionStorage).filter((k) => sessionStorage[k]!.includes(t)).map((k) => `sessionStorage ${k}`)], token)
    console.log(`info ${label}: PostHog's own storage ${stored.includes(token) ? 'DOES' : 'does not'} hold the token${holders.length ? ` (${holders.join(', ')})` : ''}`)
    await ctx.close()
  }
  // The form on that page still works under strict-origin: Chromium sends Origin on the post (the local origin is the app's own here).
  const ctx = await browser.newContext()
  watch(ctx)
  const form = await ctx.newPage()
  await form.goto(`${base}${claim}`)
  await form.fill('input[name=email]', `claim${Date.now()}@example.org`)
  await form.click('button[type=submit]')
  await form.waitForLoadState('load')
  check(!/cross_site|can only be sent from this site/.test(await form.content()), 'claim page: its form is accepted under strict-origin (Origin is still sent)')
  await ctx.close()
}

// 3d. A crafted link that asks PostHog's toolbar to load: the project key is public, so anyone can write the fragment.
{
  const fragment = encodeURIComponent(JSON.stringify({ action: 'ph_authorize', token: 'phc_qdMfDqABeKmiADpXrkpyen5EYaFeMckd2333WNk5RYNy', temporaryToken: 'x', actionId: null, userIntent: 'add-action', toolbarVersion: 'toolbar', apiURL: PROXY, dataAttributes: [], featureFlags: {} }))
  const { ctx, sent, proxyGets } = await production()
  const { page } = await visit(ctx, `https://splown.com/about#__posthog=${fragment}`)
  check(!proxyGets.some((p) => /toolbar/.test(p)) && (await page.locator('#__POSTHOG_TOOLBAR__').count()) === 0, `a crafted #__posthog link does not load the toolbar (${[...new Set(proxyGets)].join(', ')})`)
  check(pageviews(sent).length === 1, 'and the pageview of that page is still sent')
  await ctx.close()
}

// 4. Any other origin sends nothing: the local app origin itself, public page and all.
{
  const ctx = await browser.newContext()
  const hosts = new Set<string>()
  ctx.on('request', (r) => hosts.add(new URL(r.url()).host))
  watch(ctx)
  const { page } = await visit(ctx, `${base}${post}`)
  check(!(await page.evaluate(() => 'posthog' in window)) && !hosts.has('m.zabaca.com'), `${base}${post}: not measured on a development origin`)
  await ctx.close()
}

await browser.close()
const escaped = watched.filter((w) => !w.answered && !w.failed)
check(escaped.length === 0, `every request to m.zabaca.com, posthog.com and proxyhog.com hosts (${watched.length}: ${watched.filter((w) => w.answered).length} answered by this script, ${watched.filter((w) => !w.answered && w.failed).length} failed to resolve) was answered by this script or failed to resolve${escaped.length ? `: ${escaped.map((w) => `${w.method} ${w.url}`).join(', ')}` : ''}`)
if (failures.length) {
  console.log(`\n${failures.length} FAIL`)
  process.exit(1)
}
console.log('\nall PASS')
