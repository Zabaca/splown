// The app and its notifications in real Chromium, against a running local Worker (`bun run dev`, with a VAPID_PRIVATE_KEY
// in .dev.vars; `bun scripts/make-vapid-key.ts --raw` makes one):
//   - Chrome's own installability check on the manifest (no errors), the service worker takes control, and a sign-in
//     with the worker in the way still sets the session cookie;
//   - offline: a navigation with the network cut shows the offline page;
//   - signing out with notifications on takes the browser off the person's devices;
//   - a person turns notifications on from /activity (the real button and /app.js; only `pushManager.subscribe` is a
//     stand-in, because a Chromium with no Google keys cannot reach Google's push service), another person likes, replies
//     and follows, the Worker encrypts and POSTs to a stand-in push service on this machine, this script decrypts the body
//     with the device's private key and hands it to the browser's service worker through DevTools (what a push service and
//     the browser do between them), and the notification is shown;
//   - the iPhone-in-Safari hint, and no page scrolls sideways at 360 px (screenshots/pwa/).
// Usage: bun scripts/pwa-e2e.ts [base url, default http://localhost:4836] [push stand-in port, default 4999]
// The person is made through the real pages (the local mail lands in .wrangler/tmp/email/).
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium, type CDPSession, type Page } from 'playwright'
import { b64url, bytesOf } from '../src/base64url'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const port = Number(process.argv[3] ?? 4999)
const out = fileURLToPath(new URL('../screenshots/pwa/', import.meta.url))
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))
mkdirSync(out, { recursive: true })

const failures: string[] = []
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ---- The push service stand-in ------------------------------------------------------------------------------------
const received: Array<{ path: string; headers: Record<string, string>; body: Uint8Array }> = []
const pushService = Bun.serve({
  port,
  async fetch(req) {
    received.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: new Uint8Array(await req.arrayBuffer()) })
    return new Response(null, { status: 201 })
  },
})
const endpoint = `http://localhost:${port}/push/ada`

/** What a browser does with a push body (RFC 8291): its own private key, the sender's key from the body, decrypt. */
async function decrypt(body: Uint8Array, sub: { p256dh: string; auth: string; jwk: JsonWebKey }): Promise<Record<string, unknown>> {
  const te = new TextEncoder()
  const salt = body.slice(0, 16)
  const idLength = body[20]!
  const asPublic = body.slice(21, 21 + idLength)
  const uaPublic = bytesOf(sub.p256dh)!
  const priv = await crypto.subtle.importKey('jwk', sub.jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const sender = await crypto.subtle.importKey('raw', asPublic as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: sender } as EcdhKeyDeriveParams, priv, 256))
  const cat = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]))
  const hmac = async (k: Uint8Array, d: Uint8Array) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', k as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d as BufferSource))
  const hkdf = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) => (await hmac(await hmac(s, ikm), cat(info, new Uint8Array([1])))).slice(0, n)
  const ikm = await hkdf(bytesOf(sub.auth)!, shared, cat(te.encode('WebPush: info\0'), uaPublic, asPublic), 32)
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12)
  const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['decrypt'])
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, body.slice(21 + idLength)))
  let end = padded.length - 1
  while (end >= 0 && padded[end] === 0) end -= 1
  return JSON.parse(new TextDecoder().decode(padded.slice(0, end)))
}

// ---- The browser --------------------------------------------------------------------------------------------------
async function newestLink(): Promise<string> {
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`)
  const newest = files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f
  return readFileSync(newest, 'utf8').match(/http:\/\/localhost:\d+\/signin\/\S+/)![0]
}

/** Stands in for the one thing a Chromium without Google's keys cannot do: get an address from Google's push service. Everything else on the page is the real thing. */
const fakeSubscribe = (address: string) => {
  const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const fromB64 = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
  const wrap = (s: { endpoint: string; p256dh: string; auth: string; serverKey: string }) => ({
    endpoint: s.endpoint,
    options: { applicationServerKey: fromB64(s.serverKey).buffer },
    toJSON: () => ({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }),
    unsubscribe: async () => (localStorage.removeItem('__sub'), true),
  })
  PushManager.prototype.getSubscription = async () => {
    const stored = localStorage.getItem('__sub')
    return stored ? (wrap(JSON.parse(stored)) as unknown as PushSubscription) : null
  }
  PushManager.prototype.subscribe = async (options?: PushSubscriptionOptionsInit) => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const stored = {
      endpoint: address,
      p256dh: b64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
      auth: b64(crypto.getRandomValues(new Uint8Array(16))),
      serverKey: b64(new Uint8Array(options!.applicationServerKey as ArrayBuffer)),
      jwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
    }
    localStorage.setItem('__sub', JSON.stringify(stored))
    return wrap(stored) as unknown as PushSubscription
  }
}

async function overflow(page: Page, label: string) {
  const found = await page.evaluate(() => {
    const doc = document.documentElement
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.right > innerWidth + 0.5 && getComputedStyle(el).position !== 'fixed' && !el.closest('pre, .sr')
      })
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
    return { scroll: doc.scrollWidth, client: doc.clientWidth, wide }
  })
  check(found.scroll === found.client && found.wide.length === 0, `${label}: no sideways scroll at ${page.viewportSize()?.width}px${found.wide.length ? ` (${found.wide.join(' ')})` : ''}`)
}

const browser = await chromium.launch({ channel: 'chromium' })
const origin = new URL(base).origin

// Ada: a phone-sized browser that may show notifications, with the push address stand-in.
const ada = await browser.newContext({ viewport: { width: 360, height: 780 }, deviceScaleFactor: 2, permissions: ['notifications'] })
await ada.grantPermissions(['notifications'], { origin })
await ada.addInitScript(fakeSubscribe, endpoint)
const page = await ada.newPage()
const cdp: CDPSession = await ada.newCDPSession(page)
await cdp.send('ServiceWorker.enable')
let registrationId = ''
cdp.on('ServiceWorker.workerRegistrationUpdated', (e: { registrations: Array<{ registrationId: string; scopeURL: string }> }) => {
  for (const r of e.registrations) if (r.scopeURL === `${origin}/`) registrationId = r.registrationId
})

// 1. Installable, and the worker takes control.
await page.goto(`${base}/`)
// Chrome fetches the icons after load, so ask until it has; "in-incognito" is only because a test browser is never installed into.
let installErrors: string[] = []
for (let i = 0; i < 30; i++) {
  const found = (await cdp.send('Page.getInstallabilityErrors')) as { installabilityErrors: Array<{ errorId: string }> }
  installErrors = found.installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito')
  if (installErrors.length === 0) break
  await Bun.sleep(200)
}
check(installErrors.length === 0, `Chrome finds no installability errors${installErrors.length ? `: ${installErrors.join(', ')}` : ''}`)
const manifest = (await cdp.send('Page.getAppManifest')) as { url: string; errors: unknown[]; data: string }
const parsed = JSON.parse(manifest.data) as { name: string; display: string; icons: unknown[] }
check(manifest.errors.length === 0 && parsed.name === 'splown' && parsed.display === 'standalone', `the manifest parses with no errors (${parsed.icons.length} icons)`)
await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined))
await page.reload()
check(await page.evaluate(() => !!navigator.serviceWorker.controller), 'the service worker controls the page after a reload')
await page.screenshot({ path: `${out}home-visitor-360.png` })
await overflow(page, 'home (visitor)')

// 2. Sign up with the worker in the way: the session cookie is still set and sent.
const email = `pwa${Date.now()}@example.org`
await page.goto(`${base}/login`)
await page.fill('input[name=email]', email)
await page.click('button[type=submit]')
await page.waitForTimeout(1500)
await page.goto(await newestLink())
await page.waitForSelector('input[name=handle]')
const adaHandle = `ada_${Date.now() % 100000}`
await page.fill('input[name=name]', 'Ada Lovelace')
await page.fill('input[name=handle]', adaHandle)
await page.click('button[type=submit]')
await page.waitForURL('**/me*')
check((await ada.cookies(base)).some((c) => /session/.test(c.name)), 'signing in through the page with the worker active sets the session cookie')
check(await page.evaluate(() => !!navigator.serviceWorker.controller), 'and the worker still controls it')

// 3. A page of her own, for the others to like.
const htmlPath = fileURLToPath(new URL('../.wrangler/tmp/pwa-demo.html', import.meta.url))
writeFileSync(htmlPath, '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="margin:0;background:#1b1030;color:#fff;font:20px system-ui;display:grid;place-items:center;height:100vh"><h1>Bouncing dots</h1>')
await page.goto(`${base}/new`)
await page.fill('input[name=title]', 'Bouncing dots')
await page.setInputFiles('input[type=file]', htmlPath)
await page.click('button[type=submit]')
await page.waitForURL(/\/p\/\d+$/)
const postId = Number(page.url().match(/\/p\/(\d+)$/)![1])

// 4. Turn notifications on, from the activity page.
await page.goto(`${base}/activity`)
await page.waitForFunction(() => document.querySelector('[data-push-status]')?.textContent?.includes('off for this device'), undefined, { timeout: 8000 }).catch(async (e) => { console.log('STATUS:', await page.textContent('[data-push-status]'), await page.evaluate(() => Notification.permission + ' ' + !!navigator.serviceWorker.controller)); throw e })
await overflow(page, 'activity (notifications off)')
await page.screenshot({ path: `${out}activity-off-360.png`, fullPage: true })
await page.click('[data-push-on]')
await page.waitForFunction(() => document.querySelector('[data-push-status]')?.textContent?.includes('on for this device'), undefined, { timeout: 15000 })
check(true, 'the button asked for permission, subscribed, told the server, and the page now says notifications are on')
check((await page.locator('.devices li').count()) === 1, 'the device is listed')
await page.screenshot({ path: `${out}activity-on-360.png`, fullPage: true })

// 5. Someone else likes, replies and follows: the Worker pushes, the browser shows it.
const api = async (path: string, key: string, body?: unknown, method = 'POST') => {
  const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> }
}
const ben = (await (await fetch(`${base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ handle: `ben_${Date.now() % 100000}`, name: 'Ben Franklin', bio: '' }) })).json()) as { api_key: string; person: { handle: string } }
received.length = 0
check((await api(`/api/posts/${postId}/like`, ben.api_key)).status === 200, 'Ben likes her page')
for (let i = 0; i < 40 && received.length < 1; i++) await Bun.sleep(100)
check(received.length === 1, `the Worker POSTed one push to the push service (${received.length})`)
check(received[0]?.headers['content-encoding'] === 'aes128gcm' && /^vapid t=.+, k=.+$/.test(received[0]?.headers.authorization ?? ''), 'it is aes128gcm and carries a VAPID authorization')
const device = await page.evaluate(() => JSON.parse(localStorage.getItem('__sub')!))
const message = await decrypt(received[0]!.body, device)
check(message.title === `@${ben.person.handle} liked your page` && message.body === '“Bouncing dots”' && message.path === `/p/${postId}`, `decrypted with the browser's key: ${JSON.stringify(message)}`)

// What a push service and the browser do between them: hand the decrypted message to the service worker.
await cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data: JSON.stringify(message) })
let shown: Array<{ title: string; body: string; tag: string; data: { path: string } }> = []
for (let i = 0; i < 40 && shown.length === 0; i++) {
  await Bun.sleep(100)
  shown = await page.evaluate(async () => (await (await navigator.serviceWorker.getRegistration('/'))!.getNotifications()).map((n) => ({ title: n.title, body: n.body, tag: n.tag, data: n.data })))
}
check(shown.length === 1 && shown[0]!.title === message.title && shown[0]!.tag === 'likes' && shown[0]!.data.path === `/p/${postId}`, `the service worker showed it: ${JSON.stringify(shown)}`)

// More acts; the bell counts them on any page; only one more push per kind in a minute.
await api(`/api/posts/${postId}/like`, ben.api_key, undefined, 'DELETE')
await api(`/api/posts/${postId}/like`, ben.api_key)
await api('/api/posts', ben.api_key, { text: 'Love the bounce <b>bold</b>', reply_to: postId })
await api(`/api/people/${adaHandle}/follow`, ben.api_key)
for (let i = 0; i < 40 && received.length < 3; i++) await Bun.sleep(100)
check(received.length === 3, `a like again pushed nothing; the reply and the follow pushed one each (${received.length} in all)`)
await page.goto(`${base}/`)
const badge = await page.locator('nav.main .bell .badge').textContent()
check(badge === '3', `the bell shows 3 unread on the home page (${badge})`)
await overflow(page, 'home (signed in, with the bell)')
await page.screenshot({ path: `${out}home-bell-360.png` })
await page.goto(`${base}/activity`)
await page.waitForSelector('.note')
check((await page.locator('.note').count()) === 3, 'the activity page lists the like, the reply and the follow')
check((await page.locator('.note.unread').count()) === 3, 'all three are marked new the first time')
check(!(await page.content()).includes('<b>bold</b>'), 'the reply\'s markup is shown as text, not run')
await overflow(page, 'activity (with three notices)')
await page.screenshot({ path: `${out}activity-360.png`, fullPage: true })
await page.goto(`${base}/`)
check((await page.locator('nav.main .bell .badge').count()) === 0, 'viewing the page cleared the bell')

// 6. Offline: the network is cut and a page is asked for.
await ada.setOffline(true)
await page.goto(`${base}/`).catch(() => undefined)
const offlineText = await page.textContent('h1').catch(() => '')
check(offlineText === 'You are offline', `offline, a page navigation shows the offline page (${offlineText})`)
await page.screenshot({ path: `${out}offline-360.png` })
await overflow(page, 'offline')
await ada.setOffline(false)

// 7. Turn it off on this device.
await page.goto(`${base}/activity`)
await page.waitForSelector('[data-push-off]:not([hidden])')
await page.click('[data-push-off]')
await page.waitForFunction(() => document.querySelector('[data-push-status]')?.textContent?.includes('off for this device'), undefined, { timeout: 8000 }).catch(async (e) => { console.log('STATUS:', await page.textContent('[data-push-status]'), await page.evaluate(() => Notification.permission + ' ' + !!navigator.serviceWorker.controller)); throw e })
check((await page.locator('.devices li').count()) === 0, 'turning it off removed the device')

// 7b. Signing out takes this browser off her devices (the real Sign out button and /app.js), and the browser keeps its subscription.
await page.click('[data-push-on]')
await page.waitForFunction(() => document.querySelector('[data-push-status]')?.textContent?.includes('on for this device'), undefined, { timeout: 15000 })
await page.goto(`${base}/me`)
await page.click('form[action="/logout"] button')
await page.waitForURL(`${base}/`)
check(!(await ada.cookies(base)).some((c) => /session/.test(c.name)), 'the Sign out button, with /app.js in the way, still signs out')
await page.goto(`${base}/login`)
await page.fill('input[name=email]', email)
await page.click('button[type=submit]')
await page.waitForTimeout(1500)
await page.goto(await newestLink())
await page.click('form[action^="/signin/"] button')
await page.waitForURL('**/me*')
await page.goto(`${base}/activity`)
await page.waitForFunction(() => document.querySelector('[data-push-status]')?.textContent?.includes('off for this device'), undefined, { timeout: 8000 })
check((await page.locator('.devices li').count()) === 0, 'signing out removed this browser from her devices')
check(await page.evaluate(() => localStorage.getItem('__sub') !== null), 'and the browser kept its own subscription, for whoever turns notifications on next')

// 8. iPhone in Safari, not on the Home Screen: the hint, and no button.
const iphone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1', storageState: await ada.storageState() })
const phone = await iphone.newPage()
await phone.goto(`${base}/activity`)
await phone.waitForFunction(() => document.querySelector('[data-push-hint]') && !(document.querySelector('[data-push-hint]') as HTMLElement).hidden)
check((await phone.textContent('[data-push-hint]'))!.includes('Add to Home Screen'), 'iPhone in Safari is told to add splown to the Home Screen')
check((await phone.locator('[data-push-on]:visible').count()) === 0, 'and is not offered a button that cannot work')
await phone.screenshot({ path: `${out}activity-ios-390.png`, fullPage: true })

await browser.close()
pushService.stop(true)
console.log(failures.length ? `\n${failures.length} FAILED:\n${failures.join('\n')}` : '\nall checks passed')
process.exit(failures.length ? 1 : 0)
