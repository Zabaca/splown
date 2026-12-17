/**
 * `/sitemap.xml`, on the app origin only (the artifact host answers nothing but its own routes, src/app.ts, and its robots.txt
 * disallows everything but covers: ADR 0002, ADR 0017). It lists the pages a search engine may be shown: the three fixed pages, every
 * post that is `INDEXABLE` (src/posts.ts: public pages only, so an unlisted page is never here, ADR 0018) and the profile of each person who has one, newest first.
 *
 * Cost. One D1 read, and none while a copy is cached: the answer is `public, max-age=3600`, and in the Worker it is also kept in the
 * edge cache (`caches.default`, which a `Cache-Control` header alone does not do for a Worker's own response), so a crawler that asks
 * every minute reads D1 once an hour per data centre (CLAUDE.md, "Push, not poll": what matters is the cost of a request). The price is
 * that a post hidden or deleted stays listed for up to an hour; its page already answers 404 `noindex` at once, which is what drops it. An edit
 * (ADR 0020) changes no address, so the only thing an hour-old copy gets wrong is a page's lastmod, which a crawler would also learn from the page.
 *
 * Size. The protocol allows 50,000 URLs and 50 MB in one file, and one file is all this writes (a sitemap index is not needed yet:
 * that is a post count we do not have). Past the cap the oldest pages fall off the end; profiles are listed before pages, so they are
 * never what is cut. The lastmod of a page is when it last changed: its edit (`edited_at`, ADR 0020) or else when it was posted (a cover can change
 * too, and a reply is not worth a read per row); of a profile, its newest page.
 */
import { Hono } from 'hono'
import type { Deps, Env } from './db'
import { esc } from './html'
import { originsFor } from './request'
import { INDEXABLE } from './posts'
import { later } from './session'

export const MAX_URLS = 50_000
const FIXED = ['/', '/latest', '/about']
const CACHE_SECONDS = 3600

const HEADERS = {
  'content-type': 'application/xml; charset=utf-8',
  'cache-control': `public, max-age=${CACHE_SECONDS}`,
  'x-content-type-options': 'nosniff',
}

type Entry = { loc: string; lastmod?: number }

/** The sitemap's entries: fixed pages, then profiles, then pages, at most `MAX_URLS` of them, from one read. */
export async function sitemapEntries(db: Env['DB'], origin: string): Promise<Entry[]> {
  const { results } = await db
    .prepare(`SELECT p.id AS id, p.created_at AS created_at, COALESCE(p.edited_at, p.created_at) AS changed_at, a.handle AS handle FROM posts p JOIN accounts a ON a.id = p.account_id WHERE ${INDEXABLE} ORDER BY p.id DESC LIMIT ?1`)
    .bind(MAX_URLS - FIXED.length)
    .all<{ id: number; created_at: number; changed_at: number; handle: string }>()
  // Newest first, so the first page seen of a person is their newest one.
  const profiles = new Map<string, number>()
  for (const r of results) if (!profiles.has(r.handle)) profiles.set(r.handle, r.created_at)
  const newest = results[0]?.created_at
  return [
    ...FIXED.map((path) => ({ loc: `${origin}${path}`, lastmod: path === '/about' ? undefined : newest })),
    ...[...profiles].map(([handle, at]) => ({ loc: `${origin}/@${handle}`, lastmod: at })),
    ...results.map((r) => ({ loc: `${origin}/p/${r.id}`, lastmod: r.changed_at })),
  ].slice(0, MAX_URLS)
}

export const sitemapXml = (entries: Entry[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries
    .map((e) => `<url><loc>${esc(e.loc)}</loc>${e.lastmod === undefined ? '' : `<lastmod>${new Date(e.lastmod).toISOString()}</lastmod>`}</url>`)
    .join('\n')}\n</urlset>\n`

export const sitemap = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

sitemap.get('/sitemap.xml', async (c) => {
  const origin = originsFor(c).app
  // The edge cache exists only in the Worker runtime (a test has none, and stands one in to prove the read is skipped).
  const edge = typeof caches === 'undefined' ? undefined : (caches as unknown as { default: Cache }).default
  const key = new Request(`${origin}/sitemap.xml`)
  const hit = await edge?.match(key)
  if (hit) return c.body(await hit.text(), 200, HEADERS)
  const xml = sitemapXml(await sitemapEntries(c.env.DB, origin))
  if (edge) await later(c, () => edge.put(key, new Response(xml, { headers: HEADERS })))
  return c.body(xml, 200, HEADERS)
})
