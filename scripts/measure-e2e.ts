// Measurement (docs/adr/0019-public-pages-are-measured-anonymously-with-posthog-through-zabacas-proxy.md) in real Chromium, against a running local Worker
// (`bun run dev`, then `bun scripts/demo.ts`). It checks, under the real page policy, that PostHog's array.js runs with no
// violation, what an event carries, and that private pages and any other origin send nothing.
//
// The page is loaded at https://splown.com (the only origin that measures) by answering that host's requests from the local
// Worker, and https://m.zabaca.com is answered here too: its scripts are fetched for real (a GET changes nothing there), but
// nothing that sends an event ever leaves this machine, so a check does not put numbers in James's project.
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

// The new headless Chromium: the old one's client hints say HeadlessChrome (PostHog's bot filter reads them).
const browser = await chromium.launch({ channel: 'chromium' })

/** A person, signed in through the real pages; the cookie it leaves is carried to the production origin below. */
async function signIn() {
  const ctx = await browser.newContext()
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
  await page.fill('input[name=handle]', `measure_${Date.now() % 100000}`)
  await page.click('button[type=submit]')
  await page.waitForURL('**/me*')
  const handle = (await page.inputValue('input[name=handle]').catch(() => '')) || ''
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

/** A browser context whose https://splown.com is the local Worker and whose https://m.zabaca.com sends nothing out. */
async function production(cookies: { name: string; value: string }[] = []) {
  // PostHog drops every event from a browser that says HeadlessChrome or navigator.webdriver, as a bot's; here events are the thing being checked.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' })
  await ctx.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => false }))
  const sent: Sent[] = []
  const proxyGets: string[] = []
  const hosts = new Set<string>()
  ctx.on('request', (r) => hosts.add(new URL(r.url()).host))
  await ctx.route('https://splown.com/**', async (route) => {
    // Playwright's own route.fetch cannot change the scheme, so the local Worker is asked directly and its answer handed back as it is.
    const request = route.request()
    const url = new URL(request.url())
    const headers = Object.fromEntries(Object.entries(await request.allHeaders()).filter(([k]) => !k.startsWith(':') && k !== 'host'))
    const answer = await fetch(base + url.pathname + url.search, { method: request.method(), headers, body: request.postDataBuffer() ? new Uint8Array(request.postDataBuffer()!) : undefined, redirect: 'manual' })
    const out: Record<string, string> = {}
    answer.headers.forEach((v, k) => k !== 'set-cookie' && k !== 'content-encoding' && k !== 'content-length' && (out[k] = v))
    await route.fulfill({ status: answer.status, headers: out, body: Buffer.from(await answer.arrayBuffer()) })
  })
  await ctx.route(`${PROXY}/**`, async (route) => {
    const request = route.request()
    if (request.method() === 'GET') {
      proxyGets.push(new URL(request.url()).pathname)
      return route.continue()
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
  await ctx.close()
}

// 2. A signed-in person: the boolean is true and nothing names them; their own links and the reply box are not captured.
{
  const { cookies } = await signIn()
  const { ctx, sent } = await production(cookies.filter((c) => /session/.test(c.name)))
  const { page, violations } = await visit(ctx, `https://splown.com${post}`)
  const views = pageviews(sent)
  check(violations.length === 0, `signed in, ${post}: no policy violation (${violations.join('; ') || 'none'})`)
  check(views.length === 1 && views[0].properties.signed_in === true, 'signed in: signed_in is true')
  const reply = page.locator('textarea[name=text]')
  check((await reply.count()) === 1, 'signed in: the reply box is on the page')
  await reply.fill('a private reply, typed but never sent')
  // Clicks that stay on the page, so the browser does not leave before PostHog's queue is sent: the menu button (a public control,
  // which must be captured) and the person's own links (which must not be).
  await page.evaluate(() => document.querySelectorAll('a.me, a.bell').forEach((a) => a.addEventListener('click', (e) => e.preventDefault())))
  await page.locator('a.me').click()
  if ((await page.locator('a.bell').count()) > 0) await page.locator('a.bell').click()
  await page.locator('a.menubtn').click()
  await page.waitForTimeout(4500)
  const everything = JSON.stringify(flat(sent))
  const captured = flat(sent).filter((e) => e.event === '$autocapture')
  check(captured.length === 1 && /menubtn/.test(JSON.stringify(captured[0].properties.$elements ?? '')), `autocapture saw the menu button and neither of the person's own links (${captured.length} click events)`)
  check(!/a private reply/.test(everything), 'what was typed in the reply box is in no event')
  check(!/Your account|measure_\d+|Measure Person/.test(everything), 'no event names the person (handle, name or account link)')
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
  check(views[0]?.properties.$referrer === 'https://splown.com/p/unlisted', `$referrer lost the key (${views[0]?.properties.$referrer})`)
  await ctx.close()
}

// 4. Any other origin sends nothing: the local app origin itself, public page and all.
{
  const ctx = await browser.newContext()
  const hosts = new Set<string>()
  ctx.on('request', (r) => hosts.add(new URL(r.url()).host))
  const { page } = await visit(ctx, `${base}${post}`)
  check(!(await page.evaluate(() => 'posthog' in window)) && !hosts.has('m.zabaca.com'), `${base}${post}: not measured on a development origin`)
  await ctx.close()
}

await browser.close()
if (failures.length) {
  console.log(`\n${failures.length} FAIL`)
  process.exit(1)
}
console.log('\nall PASS')
