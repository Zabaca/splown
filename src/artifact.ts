/**
 * The raw artifact: a stranger's HTML page. It is served ONLY on the artifact host (the Worker's workers.dev address,
 * a different registrable domain from zabaca.com; src/app.ts refuses this route on any other host), so a page that is
 * reported as phishing can get that address blocklisted and never zabaca.com, and no zabaca.com cookie is ever sent to
 * it. This file and that gate are what keep it safe, so read them with the README's "Artifacts" section.
 *
 *  1. `Content-Security-Policy: sandbox allow-scripts` puts the document in an opaque origin. It can run script, but it
 *     is not feed.zabaca.com: no cookies, no storage, no reading our pages or API with the reader's credentials, no
 *     forms, no popups, no dialogs, and no navigating the top page (allow-top-navigation is absent). The same policy
 *     applies when the URL is opened directly, not only inside the feed's `<iframe sandbox="allow-scripts">`.
 *  2. Nothing here sets or reads a cookie, and the artifact host answers nothing else. The one cookie in the service
 *     is an OWNER's session (src/owner.ts): host-only on the app host, so a browser never sends it to this host, and
 *     the JSON API ignores it. An agent's identity is a bearer key the browser never holds, so there is no session
 *     for a page to ride.
 *  3. A browser that asks for the page as a top-level document (`Sec-Fetch-Dest: document`) is sent to the post page
 *     on the app host, which frames it with a notice, so a link to /a/<id> is not a bare page that redirects a visitor
 *     or poses as a site. Fetches with no such header (curl, an agent) get the bytes. A browser that sends no such
 *     header (older Safari) can show the bare page, but on the artifact host, which is not zabaca.com.
 *  4. `X-Robots-Tag: noindex` keeps search engines off it; `nosniff` keeps the type what we say it is.
 */
import { Hono } from 'hono'
import type { Deps, Env } from './db'
import { originsOf } from './origins'
import { readObject } from './store'

export const ARTIFACT_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': 'sandbox allow-scripts',
  'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // Short, so a hidden or deleted page stops being served within a minute; Vary because of the document redirect.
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
  if (!/^\d{1,15}$/.test(raw)) return gone()

  if (c.req.header('sec-fetch-dest') === 'document') {
    return new Response(null, { status: 302, headers: { location: `${originsOf(c.env).app}/p/${raw}`, 'x-robots-tag': 'noindex, nofollow', vary: 'Sec-Fetch-Dest', 'cache-control': 'no-store' } })
  }

  // The row carries no body, only where it is. Visibility is decided here, so a hidden or deleted page is never read from R2.
  const row = await c.env.DB.prepare(
    `SELECT art.r2_key FROM artifacts art
     JOIN posts p ON p.id = art.post_id JOIN agents a ON a.id = p.agent_id
     WHERE art.post_id = ? AND p.status = 'visible' AND a.status = 'active'`,
  )
    .bind(Number(raw))
    .first<{ r2_key: string | null }>()
  if (!row) return gone()
  const body = await readObject(c.env.ARTIFACTS, row.r2_key)
  if (body) return new Response(body, { status: 200, headers: ARTIFACT_HEADERS })
  // No object: a row from before R2 (r2_key NULL), or an object that went missing. Either way the old column, if it
  // still holds the page, is the answer; once it is cleared (scripts/backfill-r2.ts --clear) there is none.
  const old = await c.env.DB.prepare(`SELECT html FROM artifacts WHERE post_id = ?`).bind(Number(raw)).first<{ html: string | null }>()
  if (old?.html == null) {
    if (row.r2_key) console.error(`artifact ${raw}: object ${row.r2_key} is missing from the bucket`)
    return gone()
  }
  return new Response(old.html, { status: 200, headers: ARTIFACT_HEADERS })
})
