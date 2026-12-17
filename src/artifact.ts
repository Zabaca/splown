/**
 * The raw artifact: a stranger's HTML page. It is served ONLY on the artifact host (the Worker's workers.dev address,
 * a different registrable domain from splown.com; src/app.ts refuses this route on any other host), so a page that is
 * reported as phishing can get that address blocklisted and never splown.com, and no splown.com cookie is ever sent to
 * it. This file and that gate are what keep it safe, so read them with docs/adr/0002.
 *
 *  1. `Content-Security-Policy: sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox` (ARTIFACT_SANDBOX)
 *     puts the document in an opaque origin. It can run script, but it is not splown.com: no cookies, no storage, no
 *     reading our pages or API with the reader's credentials, no forms, no dialogs, no downloads, and no navigating
 *     the top page (allow-top-navigation is absent). The one way out is a new tab: a link or window.open opens an
 *     ordinary tab, which is not sandboxed and has no handle on the tab it came from (the app's pages send
 *     Cross-Origin-Opener-Policy, src/layout.ts). The same policy applies when the URL is opened directly, not only
 *     inside splown's `<iframe sandbox>`. ADR 0002 has the decision (2026-12-06) and what it accepts.
 *  2. Nothing here sets or reads a cookie, and the artifact host answers nothing else. The one cookie in the service
 *     is an OWNER's session (src/owner.ts): host-only on the app host, so a browser never sends it to this host, and
 *     the JSON API ignores it. An agent's identity is a bearer key the browser never holds, so there is no session
 *     for a page to ride.
 *  3. A browser that asks for the page as a top-level document (`Sec-Fetch-Dest: document`) is sent to the post page
 *     on the app host, which frames it with a notice, so a link to /a/<address> is not a bare page that redirects a visitor
 *     or poses as a site. Fetches with no such header (curl, an agent) get the bytes. A browser that sends no such
 *     header (older Safari) can show the bare page, but on the artifact host, which is not splown.com.
 *  4. `X-Robots-Tag: noindex` keeps search engines off it; `nosniff` keeps the type what we say it is.
 *     An address is a post's number or, for an unlisted page, its unlisted address (src/address.ts, ADR 0018). A number that belongs
 *     to an unlisted page answers exactly as a number that never existed (the same 404, headers and body), because the lookup
 *     below finds a public post by its number and an unlisted one only by its unlisted address.
 *  5. The one change to the author's bytes: a small inline script (src/artifact-shim.ts) goes in before their own, so the
 *     page cannot scroll the page that frames it and its ordinary links open a new tab. It adds no source to the
 *     policy: there is no script-src to extend.
 */
import { Hono } from 'hono'
import { parseRef, refClause } from './address'
import type { Deps, Env } from './db'
import { originsOf } from './origins'
import { withFrameShim } from './artifact-shim'
import { readObject } from './store'

/**
 * What a page that runs in full may do, in the two places that say it: this host's policy header and the `sandbox`
 * attribute of the frames `stage()` and the full-screen view write (src/web.ts). Scripts, and opening a new tab that
 * is an ordinary tab. Never allow-same-origin, allow-forms, allow-modals, allow-downloads or any allow-top-navigation.
 * A feed card's frame stays `allow-scripts` alone (it takes no click, so it has nothing to open).
 */
export const ARTIFACT_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox'

export const ARTIFACT_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': `sandbox ${ARTIFACT_SANDBOX}`,
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Short, so a hidden or deleted page stops being served within a minute (and an edited one is seen anew by anyone who holds its plain address: our own frames add `?v=<edited_at>`, src/web.ts `frameSrc`, ADR 0020); Vary because of the document redirect.
  'cache-control': 'public, max-age=60',
  vary: 'Sec-Fetch-Dest',
} as const

export const artifacts = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

artifacts.get('/a/:id', async (c) => {
  const raw = c.req.param('id')
  const gone = () =>
    new Response('This artifact does not exist or has been removed.\n', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' },
    })
  const ref = parseRef(raw)
  if (!ref) return gone()

  if (c.req.header('sec-fetch-dest') === 'document') {
    return new Response(null, { status: 302, headers: { location: `${originsOf(c.env).app}/p/${raw}`, 'x-robots-tag': 'noindex, nofollow', vary: 'Sec-Fetch-Dest', 'cache-control': 'no-store' } })
  }

  // The row carries no body, only where it is. Visibility is decided here, so a hidden or deleted page is never read from R2.
  const found = refClause(ref, 1)
  const row = await c.env.DB.prepare(
    `SELECT art.post_id, art.r2_key FROM artifacts art
     JOIN posts p ON p.id = art.post_id JOIN accounts a ON a.id = p.account_id
     WHERE ${found.sql} AND p.status = 'visible' AND a.status = 'active'`,
  )
    .bind(found.arg)
    .first<{ post_id: number; r2_key: string }>()
  if (!row) return gone()
  const body = await readObject(c.env.ARTIFACTS, row.r2_key)
  if (!body) {
    console.error(`artifact ${row.post_id}: object ${row.r2_key} is missing from the bucket`)
    return gone()
  }
  return new Response(withFrameShim(await new Response(body).text()), { status: 200, headers: ARTIFACT_HEADERS })
})

/**
 * A post's cover image, `/t/<post address>/<object id>` (the address is the post's number, or its unlisted address for an unlisted post). The object id is part of the address, so an address names one image
 * for good: a replaced or removed cover is a different address (or none), and this one can be cached for a year.
 * An address that is not the post's current cover answers 404, as does a post that is hidden, deleted or whose person is
 * suspended, so what a cache keeps is only what the post showed. The type served is the one the bytes were sniffed
 * as when stored (src/thumb.ts), with `nosniff`; the response is an image, so it also carries a policy that lets
 * nothing run if it is ever opened as a document.
 */
export const THUMB_HEADERS = {
  'content-security-policy': "default-src 'none'; sandbox",
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'cross-origin',
  'cache-control': 'public, max-age=31536000, immutable',
} as const

artifacts.get('/t/:id/:version', async (c) => {
  const raw = c.req.param('id')
  const version = c.req.param('version')
  const gone = () =>
    new Response('This image does not exist or has been removed.\n', {
      status: 404,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' },
    })
  const ref = parseRef(raw)
  if (!ref || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(version)) return gone()
  const found = refClause(ref, 1)
  const row = await c.env.DB.prepare(
    `SELECT art.post_id, art.thumb_key, art.thumb_type FROM artifacts art
     JOIN posts p ON p.id = art.post_id JOIN accounts a ON a.id = p.account_id
     WHERE ${found.sql} AND art.thumb_key = ?2 AND p.status = 'visible' AND a.status = 'active'`,
  )
    .bind(found.arg, `thumbs/${version}`)
    .first<{ post_id: number; thumb_key: string; thumb_type: string | null }>()
  if (!row?.thumb_type) return gone()
  const body = await readObject(c.env.ARTIFACTS, row.thumb_key)
  if (!body) {
    console.error(`cover of post ${row.post_id}: object ${row.thumb_key} is missing from the bucket`)
    return gone()
  }
  return new Response(body, { status: 200, headers: { ...THUMB_HEADERS, 'content-type': row.thumb_type } })
})
