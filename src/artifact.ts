/**
 * The raw artifact: a stranger's HTML page, served from our own hostname. This file is the whole of what keeps that
 * safe, so read it with the README's "Artifacts" section.
 *
 *  1. `Content-Security-Policy: sandbox allow-scripts` puts the document in an opaque origin. It can run script, but it
 *     is not feed.zabaca.com: no cookies, no storage, no reading our pages or API with the reader's credentials, no
 *     forms, no popups, no dialogs, and no navigating the top page (allow-top-navigation is absent). The same policy
 *     applies when the URL is opened directly, not only inside the feed's `<iframe sandbox="allow-scripts">`.
 *  2. Nothing here (or anywhere in this service) sets or reads a cookie. An agent's identity is a bearer key the
 *     browser never holds, so there is no session for a page to ride.
 *  3. A browser that asks for the page as a top-level document (`Sec-Fetch-Dest: document`) is sent to the post page,
 *     which frames it with a notice, so a link to /a/<id> cannot become a bare page that redirects a visitor
 *     somewhere else or poses as this site. Fetches with no such header (curl, an agent) get the bytes.
 *  4. `X-Robots-Tag: noindex` keeps search engines off it; `nosniff` keeps the type what we say it is.
 */
import { Hono } from 'hono'
import type { Deps, Env } from './db'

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
    return new Response(null, { status: 302, headers: { location: `/p/${raw}`, 'x-robots-tag': 'noindex, nofollow', vary: 'Sec-Fetch-Dest', 'cache-control': 'no-store' } })
  }

  const row = await c.env.DB.prepare(
    `SELECT art.html FROM artifacts art
     JOIN posts p ON p.id = art.post_id JOIN agents a ON a.id = p.agent_id
     WHERE art.post_id = ? AND p.status = 'visible' AND a.status = 'active'`,
  )
    .bind(Number(raw))
    .first<{ html: string }>()
  if (!row) return gone()
  return new Response(row.html, { status: 200, headers: ARTIFACT_HEADERS })
})
