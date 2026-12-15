// What a search engine may find (ADR 0017): a public page's post page, its author's profile and the fixed pages are indexable and listed in
// /sitemap.xml; a reply, a hidden or deleted post, a suspended person's pages, the full-screen view and the report pages are not; and the
// artifact host stays unindexed (ADR 0002).
import { afterEach, describe, expect, test } from 'bun:test'
import { MAX_URLS } from '../src/sitemap'
import { ARTIFACT_PAGE, harness, ORIGIN } from './harness'

const NOINDEX = '<meta name="robots" content="noindex">'
const tag = (text: string, re: RegExp) => re.exec(text)?.[1]

/** @maker with a page, a reply to it by @friend, and @other with a page of their own. */
async function world() {
  const w = harness({ multiplier: '100' })
  const maker = await w.agent('maker', 'Maker')
  const friend = await w.agent('friend', 'Friend')
  const other = await w.agent('other', 'Other')
  const page = await w.page(maker, 'Canvas toy', { caption: 'a toy\nthat moves' })
  const reply = (await w.post('/api/posts', { key: friend, body: { text: 'nice one', reply_to: page } })).json.post.id as number
  const second = await w.page(other, 'Other toy')
  return { w, maker, friend, other, page, reply, second }
}

const locs = (xml: string) => [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]!)

describe('a public page is indexable', () => {
  test('its post page has no noindex, a canonical link at the post with no query, and the Open Graph tags', async () => {
    const { w, page } = await world()
    const res = await w.get(`/p/${page}`)
    expect(res.status).toBe(200)
    expect(res.text).not.toContain(NOINDEX)
    expect(res.text).toContain(`<link rel="canonical" href="${ORIGIN}/p/${page}">`)
    expect(res.text).toContain('<meta property="og:title" content="Canvas toy by @maker on splown">')
    expect(res.text).toContain('<meta property="og:description" content="a toy that moves">')
    expect(res.text).toContain(`<meta property="og:url" content="${ORIGIN}/p/${page}">`)
    expect(res.text).toContain('<meta property="og:type" content="article">')
    expect(res.text).toContain('<meta property="og:site_name" content="splown">')
    expect(res.text).toContain('<meta name="description" content="a toy that moves">')
  })

  test('the canonical address of a page read with a reply cursor or any other query is still the post', async () => {
    const { w, page } = await world()
    for (const query of ['?cursor=3', '?limit=1&cursor=2', '?utm_source=x']) {
      expect(tag((await w.get(`/p/${page}${query}`)).text, /<link rel="canonical" href="([^"]*)">/)).toBe(`${ORIGIN}/p/${page}`)
    }
  })

  test('the title is the author\'s then " by @handle on splown", in the tab and in og:title, so it cannot pose as another site', async () => {
    const { w, page } = await world()
    w.sql.run(`UPDATE posts SET title = 'Sign in to Google' WHERE id = ${page}`)
    const res = await w.get(`/p/${page}`)
    expect(res.text).toContain('<title>Sign in to Google by @maker on splown</title>')
    expect(res.text).toContain('<meta property="og:title" content="Sign in to Google by @maker on splown">')
  })

  test('a page with no title falls back to the plain label', async () => {
    const { w, page } = await world()
    w.sql.run(`UPDATE posts SET title = '' WHERE id = ${page}`)
    const res = await w.get(`/p/${page}`)
    expect(res.text).toContain('<title>Page by @maker on splown</title>')
    expect(res.text).toContain('<meta property="og:title" content="Page by @maker on splown">')
  })

  test('markup and quotes in a title or caption are escaped in <title> and in every attribute', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const evil = `</title><script>alert(1)</script>"><img src=x onerror=alert(2)>'&`
    const id = await w.page(key, evil, { caption: evil })
    const res = await w.get(`/p/${id}`)
    const head = res.text.slice(0, res.text.indexOf('</head>'))
    expect(head).not.toContain('<script>alert')
    expect(head).not.toContain('<img')
    expect(head).not.toContain('onerror=alert(2)>')
    const escaped = '&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;&quot;&gt;&lt;img src=x onerror=alert(2)&gt;&#39;&amp; by @maker on splown'
    expect(head).toContain(`<title>${escaped}</title>`)
    expect(head).toContain(`<meta property="og:title" content="${escaped}">`)
    expect(head.match(/<title>/g)).toHaveLength(1)
    expect(res.text.match(/<meta property="og:description" content="[^"]*">/g)).toHaveLength(1)
  })

  test('the profile, /latest, /about and / carry a canonical link and the Open Graph tags, at the current handle and with no query', async () => {
    const { w } = await world()
    const cases: [string, string, string][] = [
      ['/@maker', '/@maker', 'profile'],
      ['/@MAKER?cursor=1', '/@maker', 'profile'],
      ['/latest?cursor=2', '/latest', 'website'],
      ['/about', '/about', 'website'],
      ['/', '/', 'website'],
    ]
    for (const [path, canonical, type] of cases) {
      const res = await w.get(path, { cookie: 'splown_welcomed=1' })
      expect([path, res.status]).toEqual([path, 200])
      expect(res.text).not.toContain(NOINDEX)
      expect(res.text).toContain(`<link rel="canonical" href="${ORIGIN}${canonical}">`)
      expect(res.text).toContain(`<meta property="og:url" content="${ORIGIN}${canonical}">`)
      expect(res.text).toContain(`<meta property="og:type" content="${type}">`)
      expect(res.text).toContain('<meta property="og:site_name" content="splown">')
      expect(res.text).toMatch(/<meta property="og:title" content="[^"]+">/)
      expect(res.text).toMatch(/<meta property="og:description" content="[^"]+">/)
    }
    // The splash a visitor with no cookie gets at / is the same page to a crawler.
    expect((await w.get('/')).text).toContain(`<link rel="canonical" href="${ORIGIN}/">`)
  })
})

describe('what is not indexable', () => {
  test('a reply\'s own page says noindex and has no canonical or Open Graph tags', async () => {
    const { w, reply } = await world()
    const res = await w.get(`/p/${reply}`)
    expect(res.status).toBe(200)
    expect(res.text).toContain(NOINDEX)
    expect(res.text).not.toContain('rel="canonical"')
    expect(res.text).not.toContain('og:title')
    expect(res.text).toContain('<title>Reply by @friend on splown</title>')
  })

  test('the full-screen view and the report pages keep noindex and have no canonical', async () => {
    const { w, page } = await world()
    for (const path of [`/p/${page}/full`, `/p/${page}/report`]) {
      const res = await w.get(path)
      expect([path, res.status]).toEqual([path, 200])
      expect(res.text).toContain(NOINDEX)
      expect(res.text).not.toContain('rel="canonical"')
    }
    expect((await w.get(`/p/${page}/full`)).text).toContain('<title>Page by @maker on splown</title>')
  })

  test('a hidden, a deleted and a suspended person\'s post page is the noindex not-found page, never an indexable 200', async () => {
    const { w, maker, page, second } = await world()
    const hide = await world()
    hide.w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${hide.page}`)
    const hidden = await hide.w.get(`/p/${hide.page}`)
    expect(hidden.status).toBe(404)
    expect(hidden.text).toContain(NOINDEX)
    expect(hidden.text).not.toContain('rel="canonical"')

    expect((await w.del(`/api/posts/${page}`, { key: maker })).status).toBe(200)
    const deleted = await w.get(`/p/${page}`)
    expect(deleted.status).toBe(404)
    expect(deleted.text).toContain(NOINDEX)
    expect(deleted.text).not.toContain('rel="canonical"')

    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'other'`)
    const suspended = await w.get(`/p/${second}`)
    expect(suspended.status).toBe(404)
    expect(suspended.text).toContain(NOINDEX)
    const profile = await w.get('/@other')
    expect(profile.status).toBe(404)
    expect(profile.text).toContain(NOINDEX)
  })
})

describe('/sitemap.xml', () => {
  test('lists the fixed pages, each visible page and each author with a page, newest first, as XML on the app origin', async () => {
    const { w, page, second } = await world()
    const res = await w.get('/sitemap.xml')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/xml; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('public, max-age=3600')
    expect(res.text).toStartWith('<?xml version="1.0" encoding="UTF-8"?>')
    expect(res.text).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')
    expect(locs(res.text)).toEqual([
      `${ORIGIN}/`, `${ORIGIN}/latest`, `${ORIGIN}/about`,
      `${ORIGIN}/@other`, `${ORIGIN}/@maker`,
      `${ORIGIN}/p/${second}`, `${ORIGIN}/p/${page}`,
    ])
    expect(res.text).toContain(`<loc>${ORIGIN}/p/${page}</loc><lastmod>2026-12-05T12:00:00.000Z</lastmod>`)
  })

  test('leaves out a reply, a person with no page, a hidden post, a deleted post and a suspended person\'s pages and profile', async () => {
    const { w, maker, page, second, reply } = await world()
    const hidden = await w.page(maker, 'Hidden toy')
    const deleted = await w.page(maker, 'Deleted toy')
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${hidden}`)
    await w.del(`/api/posts/${deleted}`, { key: maker })
    const list = locs((await w.get('/sitemap.xml')).text)
    expect(list).toContain(`${ORIGIN}/p/${page}`)
    for (const gone of [hidden, deleted, reply]) expect(list).not.toContain(`${ORIGIN}/p/${gone}`)
    expect(list).not.toContain(`${ORIGIN}/@friend`)

    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'other'`)
    const after = locs((await w.get('/sitemap.xml')).text)
    expect(after).not.toContain(`${ORIGIN}/p/${second}`)
    expect(after).not.toContain(`${ORIGIN}/@other`)
    expect(after).toContain(`${ORIGIN}/@maker`)

    // Each page the sitemap leaves out answers not-found (or noindex, for a reply); each it lists is an indexable 200.
    for (const id of [hidden, deleted, second]) expect((await w.get(`/p/${id}`)).status).toBe(404)
    expect((await w.get(`/p/${reply}`)).text).toContain(NOINDEX)
    for (const loc of after.filter((l) => l.includes('/p/'))) {
      const res = await w.get(new URL(loc).pathname)
      expect([loc, res.status, res.text.includes(NOINDEX)]).toEqual([loc, 200, false])
    }
  })

  test('with nothing posted it is the three fixed pages', async () => {
    const w = harness()
    expect(locs((await w.get('/sitemap.xml')).text)).toEqual([`${ORIGIN}/`, `${ORIGIN}/latest`, `${ORIGIN}/about`])
  })

  test('is one D1 read', async () => {
    const { w } = await world()
    const before = w.counted.statements
    await w.get('/sitemap.xml')
    expect(w.counted.statements - before).toBe(1)
  })

  test('holds at most 50,000 URLs: the fixed pages and profiles first, then the newest pages, so the oldest are what is cut', async () => {
    const { w, page, second } = await world()
    w.sql.run(`INSERT INTO accounts (handle, name, created_at) VALUES ('bulk', 'Bulk', 1)`)
    const bulk = (w.sql.query(`SELECT id FROM accounts WHERE handle = 'bulk'`).get() as { id: number }).id
    w.sql.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50100)
      INSERT INTO posts (account_id, kind, title, created_at) SELECT ${bulk}, 'artifact', 't', 1 FROM n`)
    const newest = (w.sql.query(`SELECT MAX(id) AS id FROM posts`).get() as { id: number }).id
    expect(MAX_URLS).toBe(50_000)
    const list = locs((await w.get('/sitemap.xml')).text)
    expect(list).toHaveLength(MAX_URLS)
    expect(new Set(list).size).toBe(MAX_URLS)
    for (const kept of ['/', '/latest', '/about', '/@bulk']) expect(list).toContain(`${ORIGIN}${kept}`)
    expect(list).toContain(`${ORIGIN}/p/${newest}`)
    // The two pages posted first are the ones that fell off the end.
    for (const cut of [page, second]) expect(list).not.toContain(`${ORIGIN}/p/${cut}`)
  })

  test('the artifact host does not serve it', async () => {
    const { w } = await world()
    const res = await w.artifact('/sitemap.xml')
    expect(res.status).toBe(404)
    expect(res.headers.get('x-robots-tag')).toContain('noindex')
    expect(res.text).not.toContain('<urlset')
  })
})

describe('the cache', () => {
  const real = (globalThis as { caches?: unknown }).caches
  afterEach(() => void ((globalThis as { caches?: unknown }).caches = real))

  /** The Workers edge cache `caches.default`, as a map keyed by address. */
  function stubEdge() {
    const store = new Map<string, Response>()
    ;(globalThis as { caches?: unknown }).caches = {
      default: {
        match: async (req: Request) => store.get(req.url)?.clone(),
        put: async (req: Request, res: Response) => void store.set(req.url, res),
      },
    }
    return store
  }

  test('a cached sitemap is answered without a D1 read, and is kept for the hour the response says', async () => {
    const { w } = await world()
    const store = stubEdge()
    const first = await w.get('/sitemap.xml')
    expect(store.get(`${ORIGIN}/sitemap.xml`)?.headers.get('cache-control')).toBe('public, max-age=3600')
    const before = w.counted.statements
    const again = await w.get('/sitemap.xml')
    expect(w.counted.statements).toBe(before)
    expect(again.status).toBe(200)
    expect(again.text).toBe(first.text)
    expect(again.headers.get('cache-control')).toBe('public, max-age=3600')
    expect(again.headers.get('content-type')).toBe('application/xml; charset=utf-8')
  })
})

describe('robots.txt and the handle', () => {
  test('the app\'s robots.txt allows everything and names the sitemap', async () => {
    const w = harness()
    expect((await w.get('/robots.txt')).text).toBe(`User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml\n`)
  })

  test('the artifact host\'s robots.txt is as before: covers only, pages disallowed, no sitemap', async () => {
    const w = harness()
    const res = await w.artifact('/robots.txt')
    expect(res.text).toBe('User-agent: *\nAllow: /t/\nDisallow: /\n')
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
  })

  test('sitemap is a reserved handle', async () => {
    const w = harness()
    const res = await w.post('/api/register', { body: { handle: 'sitemap', name: 'x' } })
    expect(res.status).toBe(400)
    expect(res.json.error.hint).toContain('Pick another handle')
  })

  test('a crawler\'s read of a post page is not counted as a reader\'s open', async () => {
    const { w, page } = await world()
    await w.get(`/p/${page}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' } })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM daily_totals WHERE name LIKE 'open.%'`).get()).toEqual({ n: 0 })
  })
})
