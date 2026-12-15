/**
 * A person's browser session, and the helpers the signed-in pages share. The session is a cookie and this file is the
 * only place that reads or sets one:
 *   - `__Host-splown_session`: HttpOnly, Secure, SameSite=Lax, Path=/, no Domain. The `__Host-` prefix makes a browser
 *     refuse it unless it is host-only and Secure, so it can never be sent to another subdomain or the artifact host.
 *     (A local http:// run uses `splown_session` without Secure, the one place that differs.)
 *   - It is never read by the JSON API (src/api.ts), so a cookie cannot authenticate an API call and a page of
 *     strangers' HTML has nothing to borrow. Identity there is the bearer key, as before.
 *   - Every POST made with it goes through `assertOwnForm` (Origin must be this app's). SameSite=Lax is the second wall.
 */
import { sessionPerson, type Me } from './account'
import { ApiError } from './errors'
import { html, Raw } from './html'
import { layout, pageCsp } from './layout'
import { assertOwnForm, limit, originsFor, personActor, type AppContext } from './request'

const isHttps = (c: AppContext) => originsFor(c).app.startsWith('https://')
const cookieName = (c: AppContext) => (isHttps(c) ? '__Host-splown_session' : 'splown_session')

export const sessionCookie = (c: AppContext, value: string, maxAgeSeconds: number) =>
  `${cookieName(c)}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Lax${isHttps(c) ? '; Secure' : ''}`

export function sessionToken(c: AppContext): string | null {
  const name = cookieName(c)
  for (const part of (c.req.header('cookie') ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return null
}

/** The signed-in person, or null. At most one lookup, and none when the browser sent no session cookie. */
export async function signedIn(c: AppContext): Promise<Me | null> {
  const token = sessionToken(c)
  return token ? sessionPerson(c.env.DB, token, c.get('deps').now()) : null
}

export const asViewer = (me: Me | null) => (me ? { handle: me.handle, name: me.name, unread: me.unread } : null)

/**
 * Pages whose address is a secret: a link mailed to someone (claim, sign-in, connect, unsubscribe) or an authorization request
 * (its `state` and PKCE challenge are in the query). Their header, rail and footer link to public pages, and the browser tells
 * those pages where it came from.
 */
const SECRET_ADDRESS = /^\/(?:claim|signin|connect|unsubscribe)\/|^\/oauth\/authorize(?:\/|$)/
export const hasSecretAddress = (path: string) => SECRET_ADDRESS.test(path)

/**
 * Everything private to one person: never indexed or cached. The referrer policy is `same-origin` (a full address to our own
 * pages, nothing to anyone else), and `strict-origin` for a page with a secret address: the next page is told only that the
 * reader came from splown.com. Never `no-referrer`: it makes a browser send `Origin: null` on our own forms, and `assertOwnForm`
 * refuses every one. `strict-origin` leaves `Origin` alone, so those forms work.
 */
export function privatePage(c: AppContext, content: Raw, status: number = 200, extra: Record<string, string> = {}) {
  return c.body(content.s, status as 200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': pageCsp(originsFor(c).artifact),
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
    'referrer-policy': hasSecretAddress(c.req.path) ? 'strict-origin' : 'same-origin',
    ...extra,
  })
}

/** A form or a message: one narrow column. A list of a person's own things uses `listShell`. */
export const shell = (title: string, body: Raw, viewer?: { handle: string; name: string } | null) => layout({ title, noindex: true, width: 'narrow', body, viewer })
export const listShell = (title: string, body: Raw, viewer?: { handle: string; name: string } | null) => layout({ title, noindex: true, body, viewer })

export function errorPage(c: AppContext, error: ApiError, viewer?: { handle: string; name: string } | null) {
  const extra: Record<string, string> = error.status === 429 ? { 'retry-after': String(error.extra.retry_after_seconds ?? 60) } : {}
  const links = viewer ? html`<a class="btn secondary" href="/me">Your account</a>` : html`<a class="btn" href="/login">Sign in</a>`
  return privatePage(
    c,
    shell('That did not work', html`<h1>That did not work</h1><p class="lede">${error.message} ${error.hint}</p><p class="actions">${links}<a class="btn secondary" href="/">Back to splown</a></p>`, viewer),
    error.status,
    extra,
  )
}

/** A route that turns an ApiError into a page a person can read, never the plain-text answer the JSON-only handler gives. */
export const guarded = (handler: (c: AppContext) => Promise<Response>) => async (c: AppContext) => {
  try {
    return await handler(c)
  } catch (error) {
    if (error instanceof ApiError) return errorPage(c, error, asViewer(await signedIn(c).catch(() => null)))
    throw error
  }
}

/** The shared start of every POST a signed-in person makes: our own form (Origin), a session, and the write limit. A person with no session is sent to sign in. */
export async function act(c: AppContext, run: (who: Me) => Promise<Response>): Promise<Response> {
  assertOwnForm(c)
  const who = await signedIn(c)
  if (!who) return toLogin()
  await limit(c, personActor(who), ['write'])
  return run(who)
}

export const goto =(to: string, cookie?: string) => new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) } })

export const toLogin = () => goto('/login')

/** Where a form sends the person back to: a path on this site that the page itself named, never anything else. */
export function backTo(form: URLSearchParams, fallback: string): string {
  const next = form.get('next') ?? ''
  return /^\/(?!\/)[A-Za-z0-9_@\-./?=&%#]*$/.test(next) ? next : fallback
}

/**
 * Run `work` after the response is sent, so that nothing it does (D1 statements, the send) is on the reply's clock.
 * It is started only after `waitUntil` has the promise, never before. With no execution context (a test) it runs first.
 */
export async function later(c: AppContext, work: () => Promise<unknown>): Promise<void> {
  let ctx: { waitUntil(p: Promise<unknown>): void } | undefined
  try {
    ctx = c.executionCtx
  } catch {
    ctx = undefined
  }
  if (ctx) {
    ctx.waitUntil(
      Promise.resolve()
        .then(work)
        .catch((error) => console.error('[splown] background work failed', String((error as Error)?.message ?? error).slice(0, 200))),
    )
  } else await work()
}

/** A POST button on its own, for an action that needs no fields. `next` (a path on this site) is where the person lands after. */
export const button = (action: string, label: string, opts: { cls?: string; next?: string } = {}) =>
  html`<form class="inline" method="post" action="${action}">${opts.next ? html`<input type="hidden" name="next" value="${opts.next}">` : ''}<button type="submit" class="${opts.cls ?? 'secondary'}">${label}</button></form>`
