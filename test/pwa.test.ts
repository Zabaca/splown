// splown as an installable app: the manifest (Chrome's installability needs), the icons (real PNGs of the sizes the
// manifest names), the head tags every page carries, the service worker (run in a stand-in for a worker's world: what it
// answers, what it never touches, what a push shows and where a tap goes), and that none of it is served on the artifact host.
import { describe, expect, test } from 'bun:test'
import { harness, ORIGIN } from './harness'

const manifestOf = async (w = harness()) => (await w.get('/manifest.webmanifest')).json

/** Width and height from a PNG's header, and whether it is a PNG at all. */
function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (sig.some((b, i) => bytes[i] !== b)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

describe('the manifest', () => {
  test('meets what Chrome asks of an installable app', async () => {
    const w = harness()
    const res = await w.get('/manifest.webmanifest')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/manifest+json')
    const m = res.json
    expect(m.name).toBe('splown')
    expect(m.short_name).toBe('splown')
    expect(m.start_url).toBe('/')
    expect(m.scope).toBe('/')
    expect(m.display).toBe('standalone')
    expect(m.id).toBe('/')
    expect(m.theme_color).toBe('#14121a')
    expect(m.background_color).toBe('#14121a')
    // A 192 and a 512 icon, and a maskable one, each a path this app serves.
    const sizes = (purpose: string) => m.icons.filter((i: { purpose: string }) => i.purpose === purpose).map((i: { sizes: string }) => i.sizes)
    expect(sizes('any')).toEqual(['192x192', '512x512'])
    expect(sizes('maskable')).toEqual(['512x512'])
    for (const icon of m.icons) expect(icon.type).toBe('image/png')
  })

  test('the theme colour is the one the pages declare', async () => {
    const w = harness()
    const page = (await w.get('/')).text
    expect(page).toContain(`<meta name="theme-color" content="${(await manifestOf(w)).theme_color}">`)
  })

  test('every icon it names is a PNG of exactly that size, and the touch icon is 180', async () => {
    const w = harness()
    const m = await manifestOf(w)
    for (const icon of m.icons) {
      const res = await w.bytes(icon.src)
      expect(res.status, icon.src).toBe(200)
      expect(res.headers.get('content-type')).toBe('image/png')
      const [width] = icon.sizes.split('x').map(Number)
      expect(pngSize(res.bytes), icon.src).toEqual({ width, height: width })
    }
    expect(pngSize((await w.bytes('/icons/apple-touch-icon.png')).bytes)).toEqual({ width: 180, height: 180 })
    expect(pngSize((await w.bytes('/icons/badge-96.png')).bytes)).toEqual({ width: 96, height: 96 })
    expect((await w.get('/icons/nope.png')).status).toBe(404)
    expect((await w.get('/icons/..%2Fsw.js')).status).toBe(404)
    // The two paths browsers ask for on their own.
    expect((await w.get('/favicon.ico')).headers.get('content-type')).toBe('image/png')
    expect((await w.get('/apple-touch-icon.png')).status).toBe(200)
  })

  test('shortcuts point at pages that exist on this site', async () => {
    const m = await manifestOf()
    expect(m.shortcuts.map((s: { url: string }) => s.url)).toEqual(['/activity', '/new'])
  })
})

describe('the head of every page', () => {
  test('links the manifest and the touch icon and sets the iOS tags, on a visitor\'s page and a person\'s', async () => {
    const w = harness({ multiplier: '10' })
    const person = await w.person('ada@example.org', 'ada', 'Ada')
    for (const [path, cookie] of [['/', undefined], ['/login', undefined], ['/offline', undefined], ['/me', person.cookie], ['/activity', person.cookie], ['/nope', undefined]] as const) {
      const text = (await w.get(path, { cookie })).text
      expect(text, path).toContain('<link rel="manifest" href="/manifest.webmanifest">')
      expect(text, path).toContain('<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">')
      expect(text, path).toContain('<meta name="apple-mobile-web-app-capable" content="yes">')
      expect(text, path).toContain('<meta name="mobile-web-app-capable" content="yes">')
      expect(text, path).toContain('<meta name="apple-mobile-web-app-title" content="splown">')
      expect(text, path).toContain('<script src="/app.js" defer></script>')
      expect(text, path).toContain('width=device-width,initial-scale=1')
    }
  })

  test('every page has the menu button before the logo and one rail (the drawer), which marks the page it is on', async () => {
    const w = harness({ multiplier: '10' })
    const person = await w.person('ada@example.org', 'ada', 'Ada')
    for (const [path, cookie, current] of [['/', 'splown_welcomed=1', 'Home'], ['/following', person.cookie, 'Following'], ['/activity', person.cookie, 'Activity'], ['/about', undefined, 'About splown'], ['/login', undefined, ''], ['/me', person.cookie, ''], ['/nope', undefined, '']] as const) {
      const text = (await w.get(path, { cookie })).text
      expect(text, path).toMatch(/<a class="menubtn" href="#menu" aria-controls="menu" aria-label="Menu">.*<\/a><a class="brand" href="\/">/)
      expect(text.split('<aside class="rail" id="menu">').length, path).toBe(2)
      expect(text.split('aria-label="Browse"').length, path).toBe(2)
      const marked = [...text.matchAll(/<a href="[^"]*" aria-current="page"><svg[^>]*>.*?<\/svg><span>([^<]*)<\/span>/g)].map((m) => m[1])
      expect(marked, path).toEqual(current ? [current] : [])
    }
    // Signed out the rail has no Activity or You; signed in it has both.
    expect((await w.get('/login')).text).not.toContain('<span>Activity</span>')
    expect((await w.get('/me', { cookie: person.cookie })).text).toContain('<span>You</span>')
  })

  test('the drawer opens and closes with no script (a fragment), and the script adds the rest', async () => {
    const w = harness()
    const css = (await w.get('/about')).text
    expect(css).toContain('.rail:target')
    expect(css).toContain('href="#closed"')
    const js = (await w.get('/app.js')).text
    for (const part of ['aria-expanded', "event.key === 'Escape'", 'menu-open', "'#menu'"]) expect(js).toContain(part)
  })

  test('the policy lets the page reach only its own manifest, worker and script', async () => {
    const csp = (await harness().get('/')).headers.get('content-security-policy')!
    for (const part of ["script-src 'self'", "worker-src 'self'", "manifest-src 'self'", "connect-src 'self'", "default-src 'none'"]) expect(csp).toContain(part)
  })
})

describe('the script and the worker are served as files', () => {
  test('/app.js and /sw.js are JavaScript that is checked on every load, and the worker may control the whole site', async () => {
    const w = harness()
    for (const path of ['/app.js', '/sw.js']) {
      const res = await w.get(path)
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
      expect(res.headers.get('cache-control')).toBe('no-cache')
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.text).not.toContain('\u2014')
    }
    const sw = await w.get('/sw.js')
    expect(sw.headers.get('service-worker-allowed')).toBe('/')
    // A policy on the worker would hold its own fetches to it (default-src 'none' would stop the network-first fetch).
    expect(sw.headers.get('content-security-policy')).toBeNull()
  })

  test('none of it is served on the artifact host, where strangers\' pages are', async () => {
    const w = harness()
    for (const path of ['/manifest.webmanifest', '/sw.js', '/app.js', '/offline', '/icons/icon-192.png', '/favicon.ico', '/apple-touch-icon.png']) {
      const res = await w.artifact(path)
      expect(res.status, path).toBe(404)
    }
  })

  test('the offline page is a page of the site with a way back', async () => {
    const res = await harness().get('/offline')
    expect(res.status).toBe(200)
    expect(res.text).toContain('You are offline')
    expect(res.text).toContain('href="/"')
    expect(res.headers.get('x-robots-tag')).toContain('noindex')
  })
})

// ---- The service worker, run in a stand-in for a worker's world -----------------------------------------------------

type Handler = (event: Record<string, unknown>) => void

function worker(source: string, opts: { online?: boolean; windows?: Array<{ url: string; focus: () => Promise<void>; navigate?: (to: string) => Promise<unknown> }> } = {}) {
  const listeners: Record<string, Handler> = {}
  const store = new Map<string, Map<string, unknown>>()
  const shown: Array<{ title: string; options: Record<string, unknown> }> = []
  const opened: string[] = []
  const fetched: string[] = []
  let online = opts.online ?? true
  class FakeRequest {
    constructor(public url: string, public init: Record<string, unknown> = {}) {}
  }
  const FakeResponse = { error: () => ({ error: true }) }
  const caches = {
    async open(name: string) {
      if (!store.has(name)) store.set(name, new Map())
      const entries = store.get(name)!
      return { add: async (req: { url: string }) => void entries.set(new URL(req.url, 'https://splown.test').pathname, { cached: req.url }), match: async (path: string) => entries.get(path) }
    },
    async keys() {
      return [...store.keys()]
    },
    async delete(name: string) {
      return store.delete(name)
    },
  }
  const self = {
    addEventListener: (type: string, fn: Handler) => void (listeners[type] = fn),
    skipWaiting: async () => undefined,
    location: { origin: 'https://splown.test' },
    clients: { claim: async () => undefined, matchAll: async () => opts.windows ?? [], openWindow: async (to: string) => void opened.push(to) },
    registration: { showNotification: async (title: string, options: Record<string, unknown>) => void shown.push({ title, options }), pushManager: {} },
  }
  const fetchImpl = async (req: { url: string }) => {
    fetched.push(req.url)
    if (!online) throw new TypeError('network down')
    return { fromNetwork: req.url }
  }
  new Function('self', 'caches', 'fetch', 'Request', 'Response', 'URL', source)(self, caches, fetchImpl, FakeRequest, FakeResponse, URL)
  const waits: Array<Promise<unknown>> = []
  const event = (extra: Record<string, unknown>) => ({ waitUntil: (p: Promise<unknown>) => void waits.push(p), ...extra })
  return {
    shown,
    opened,
    fetched,
    cached: () => [...store.values()].flatMap((m) => [...m.keys()]),
    offline: () => void (online = false),
    async install() {
      listeners.install?.(event({}))
      await Promise.all(waits.splice(0))
    },
    async activate() {
      listeners.activate?.(event({}))
      await Promise.all(waits.splice(0))
    },
    /** A request the page makes; returns what the worker answered, or 'passed' when it did not call respondWith. */
    async request(url: string, init: { mode?: string; method?: string } = {}): Promise<unknown> {
      let answer = null as Promise<unknown> | null
      listeners.fetch?.(event({ request: { url, mode: init.mode ?? 'navigate', method: init.method ?? 'GET' }, respondWith: (p: Promise<unknown>) => void (answer = p) }))
      return answer ? await answer : 'passed'
    },
    async push(data: unknown) {
      listeners.push?.(event({ data: { json: () => data } }))
      await Promise.all(waits.splice(0))
    },
    async tap(data: Record<string, unknown>) {
      let closed = false
      listeners.notificationclick?.(event({ notification: { data, close: () => void (closed = true) } }))
      await Promise.all(waits.splice(0))
      return closed
    },
  }
}

const SW = async () => (await harness().get('/sw.js')).text

describe('the service worker', () => {
  test('installs by keeping the offline page, and cleans up older caches when it takes over', async () => {
    const w = worker(await SW())
    await w.install()
    expect(w.cached()).toEqual(['/offline'])
    await w.activate()
    expect(w.cached()).toEqual(['/offline'])
  })

  test('a page navigation goes to the network, and when the network fails, to the offline page', async () => {
    const w = worker(await SW())
    await w.install()
    expect(await w.request(`${ORIGIN}/`)).toEqual({ fromNetwork: `${ORIGIN}/` })
    w.offline()
    expect(await w.request(`${ORIGIN}/p/3`)).toEqual({ cached: '/offline' })
  })

  test('it keeps no page: what it holds is the offline page and nothing else, however many it has fetched', async () => {
    const w = worker(await SW())
    await w.install()
    for (const path of ['/', '/p/1', '/activity', '/me', '/@ada']) await w.request(`${ORIGIN}${path}`)
    expect(w.cached()).toEqual(['/offline'])
  })

  test('it never touches the API, MCP, OAuth, sign-in, claim, connect, sign-out or artifact host paths', async () => {
    const w = worker(await SW())
    await w.install()
    for (const path of ['/api/me', '/api/timeline/global', '/mcp', '/oauth/token', '/.well-known/oauth-protected-resource/mcp', '/login', '/signin/link_abc', '/claim/claim_abc', '/connect/abc', '/logout', '/a/12', '/t/12/abc']) {
      expect(await w.request(`${ORIGIN}${path}`), path).toBe('passed')
    }
    expect(w.fetched).toEqual([])
  })

  test('form posts, other kinds of request and other sites\' addresses are not its business', async () => {
    const w = worker(await SW())
    await w.install()
    expect(await w.request(`${ORIGIN}/p/1/like`, { method: 'POST' })).toBe('passed')
    expect(await w.request(`${ORIGIN}/login`, { method: 'POST' })).toBe('passed')
    expect(await w.request(`${ORIGIN}/app.js`, { mode: 'no-cors' })).toBe('passed')
    expect(await w.request(`${ORIGIN}/api/home`, { mode: 'cors' })).toBe('passed')
    expect(await w.request('https://feed-artifacts.example/a/1')).toBe('passed')
    expect(w.fetched).toEqual([])
  })

  test('a push shows what the server wrote, with the site\'s icon, and only a path on this site is ever opened', async () => {
    const w = worker(await SW())
    await w.push({ v: 1, title: '@ada liked your page', body: '“Bouncing dots”', tag: 'likes', path: '/p/9' })
    expect(w.shown[0]).toEqual({
      title: '@ada liked your page',
      options: { body: '“Bouncing dots”', tag: 'likes', renotify: true, icon: '/icons/icon-192.png', badge: '/icons/badge-96.png', data: { path: '/p/9' } },
    })
    for (const path of ['//evil.example/x', '/\\evil.example/x', 'https://evil.example', 'javascript:alert(1)', 5, undefined]) {
      await w.push({ title: 't', path })
      expect(w.shown[w.shown.length - 1]!.options.data, String(path)).toEqual({ path: '/activity' })
    }
    // A push that is not ours to read still shows something.
    await w.push(null)
    expect(w.shown[w.shown.length - 1]!.title).toBe('splown')
  })

  test('a tap closes the notification and opens its page: in a window already open if there is one, else a new one', async () => {
    const navigated: string[] = []
    const focused: string[] = []
    const open = { url: `${ORIGIN}/`, focus: async () => void focused.push('yes'), navigate: async (to: string) => void navigated.push(to) }
    const withWindow = worker(await SW(), { windows: [open] })
    expect(await withWindow.tap({ path: '/p/9' })).toBe(true)
    expect(focused).toEqual(['yes'])
    expect(navigated).toEqual(['/p/9'])
    expect(withWindow.opened).toEqual([])
    const without = worker(await SW(), { windows: [{ url: 'https://other.example/', focus: async () => undefined }] })
    await without.tap({ path: '/@ada' })
    expect(without.opened).toEqual(['/@ada'])
    const hostile = worker(await SW())
    await hostile.tap({ path: '//evil.example' })
    expect(hostile.opened).toEqual(['/activity'])
  })
})
