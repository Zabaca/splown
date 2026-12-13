/**
 * OAuth 2.1 for remote MCP clients (Claude, Cursor, anything that follows the MCP authorization spec): the discovery
 * documents, dynamic client registration, the authorization page and the token endpoint. Hand-written over D1 because
 * the library for it needs a KV namespace, which the zbc cloudflare module cannot make.
 *
 *   discovery   /.well-known/oauth-protected-resource[/mcp] (RFC 9728) and /.well-known/oauth-authorization-server (RFC 8414)
 *   register    POST /oauth/register (RFC 7591): public clients only, a few redirect URIs, rate limited; the client is a row nobody trusts
 *   authorize   GET/POST /oauth/authorize: the person's own web session decides. Not signed in: through /login and back.
 *               Signed in: a page that names the app and where the browser goes next, with Allow and Deny (the POST is
 *               an own-form POST, Origin checked). PKCE (S256) is required, the code lasts 10 minutes and works once.
 *               A request that is wrong goes back to the app by itself only when the app is on the person's own machine
 *               (localhost, or an app's own scheme); to a website it is a page with a link (`errorBack`), because anyone
 *               can register a client, and a link here that forwarded by itself would be a bounce to their site.
 *   token       POST /oauth/token: the code and its PKCE verifier buy an access token. The token IS a splown API key (a row of
 *               `api_keys`, tied to the client), so the person sees it on /me and can pause or revoke it like any agent, and
 *               everything that accepts a key accepts it. There is no refresh token and no expiry: it lasts until revoked,
 *               and an app whose token stops working (401) simply asks again.
 *
 * Nothing here reads or sets a cookie except through the existing session helpers, and the pages are on the app host only.
 */
import { Hono, type MiddlewareHandler } from 'hono'
import { addOAuthKey, otherKeyCount, MAX_KEYS_PER_PERSON, type Me } from './account'
import { newToken, sha256Hex, TOKEN_SHAPE } from './crypto'
import type { Db, Deps, Env } from './db'
import { ApiError } from './errors'
import { html, Raw } from './html'
import { limit, edgeLimit, originsFor, readForm, readJson, type AppContext } from './request'
import { emailForm } from './auth'
import { act, asViewer, guarded, privatePage, shell, signedIn } from './session'
import { SIZES } from './validate'

export const SCOPE = 'splown'
const CODE_MINUTES = 10

export const oauth = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

const resourceOf = (c: AppContext) => `${originsFor(c).app}/mcp`

// ---- CORS: the documents and the two machine endpoints carry no cookie, so any origin may read them -----------------

const OPEN = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization, mcp-protocol-version', 'access-control-max-age': '600' }

const cors: MiddlewareHandler = async (c, next) => {
  if (c.req.method === 'OPTIONS') return c.body(null, 204, OPEN)
  await next()
  for (const [name, value] of Object.entries(OPEN)) c.header(name, value)
}
oauth.use('/.well-known/*', cors)
oauth.use('/oauth/register', cors)
oauth.use('/oauth/token', cors)

// ---- Discovery ------------------------------------------------------------------------------------------------------

const protectedResource = (c: AppContext) => {
  const origin = originsFor(c).app
  return c.json(
    {
      resource: resourceOf(c),
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: [SCOPE],
      resource_name: 'splown',
      resource_documentation: `${origin}/skill.md`,
    },
    200,
    { 'cache-control': 'public, max-age=300' },
  )
}
oauth.get('/.well-known/oauth-protected-resource', protectedResource)
oauth.get('/.well-known/oauth-protected-resource/mcp', protectedResource)

oauth.get('/.well-known/oauth-authorization-server', (c) => {
  const origin = originsFor(c).app
  return c.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      scopes_supported: [SCOPE],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      service_documentation: `${origin}/skill.md`,
    },
    200,
    { 'cache-control': 'public, max-age=300' },
  )
})

// ---- Errors in OAuth's own shape ------------------------------------------------------------------------------------

const oauthError = (c: AppContext, status: number, error: string, description: string, extra: Record<string, string> = {}) =>
  c.json({ error, error_description: description }, status as 400, { 'cache-control': 'no-store', pragma: 'no-cache', ...extra })

/** An ApiError from a shared helper (a body cap, a rate limit) in OAuth's shape. */
const asOauthError = (c: AppContext, error: ApiError) =>
  error.status === 429
    ? oauthError(c, 429, 'temporarily_unavailable', `${error.message} ${error.hint}`, { 'retry-after': String(error.extra.retry_after_seconds ?? 60) })
    : oauthError(c, error.status === 415 || error.status === 413 ? 400 : error.status, 'invalid_request', `${error.message} ${error.hint}`)

// ---- Clients (dynamic registration) ---------------------------------------------------------------------------------

type Client = { id: string; name: string; redirectUris: string[] }

const DANGEROUS_SCHEMES = new Set(['javascript:', 'data:', 'file:', 'blob:', 'about:', 'vbscript:', 'ftp:', 'ws:', 'wss:', 'http:', 'https:'])
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/** A redirect URI a client may register: https, http on the loopback (an app on the person's own machine), or an app's own scheme (cursor://, claude://). Never a script, data or file URL, never http elsewhere, never a fragment or a password. Null when it is none of those. */
export function parseRedirectUri(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 500 || /[\s\x00-\x1f]/.test(input)) return null
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.hash || url.username || url.password || input.includes('#')) return null
  if (url.protocol === 'https:') return url.hostname ? input : null
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname) ? input : null
  if (DANGEROUS_SCHEMES.has(url.protocol) || !/^[a-z][a-z0-9+.-]*:$/.test(url.protocol)) return null
  return input
}

/** Whether `given` is a registered redirect URI. Exactly, except that a loopback http URI may differ in its port (an app on the person's machine picks a free one). */
export function redirectMatches(registered: string[], given: string): boolean {
  if (registered.includes(given)) return true
  let g: URL
  try {
    g = new URL(given)
  } catch {
    return false
  }
  if (g.protocol !== 'http:' || !LOOPBACK.has(g.hostname)) return false
  return registered.some((r) => {
    try {
      const u = new URL(r)
      return u.protocol === 'http:' && u.hostname === g.hostname && u.pathname === g.pathname && u.search === g.search
    } catch {
      return false
    }
  })
}

const cleanClientName = (input: unknown) =>
  (typeof input === 'string' ? input : '')
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N} ._()+-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim()

oauth.post('/oauth/register', async (c) => {
  try {
    await edgeLimit(c, 'RL_REGISTER')
    const body = await readJson(c, SIZES.smallBody)
    const uris = body.redirect_uris
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5) return oauthError(c, 400, 'invalid_redirect_uri', 'redirect_uris must list 1 to 5 redirect URIs.')
    const redirectUris: string[] = []
    for (const uri of uris) {
      const ok = parseRedirectUri(uri)
      if (!ok) return oauthError(c, 400, 'invalid_redirect_uri', 'A redirect URI must be https, http on localhost, or an app scheme, with no fragment.')
      if (!redirectUris.includes(ok)) redirectUris.push(ok)
    }
    const method = body.token_endpoint_auth_method
    if (method !== undefined && method !== 'none') return oauthError(c, 400, 'invalid_client_metadata', 'Only public clients are supported: token_endpoint_auth_method must be "none".')
    for (const field of ['grant_types', 'response_types'] as const) {
      const value = body[field]
      if (value !== undefined && (!Array.isArray(value) || !value.every((v) => v === (field === 'grant_types' ? 'authorization_code' : 'code') || v === 'refresh_token'))) {
        return oauthError(c, 400, 'invalid_client_metadata', `${field} may only be ["${field === 'grant_types' ? 'authorization_code' : 'code'}"].`)
      }
    }
    const name = cleanClientName(body.client_name) || 'An app'
    await limit(c, null, ['oauthClient'])
    const now = c.get('deps').now()
    const id = newToken('client_')
    await c.env.DB.prepare(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)`).bind(id, name, JSON.stringify(redirectUris), now).run()
    return c.json(
      {
        client_id: id,
        client_id_issued_at: Math.floor(now / 1000),
        client_name: name,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: SCOPE,
      },
      201,
      { 'cache-control': 'no-store' },
    )
  } catch (error) {
    if (error instanceof ApiError) return asOauthError(c, error)
    throw error
  }
})

async function clientById(db: Db, id: string): Promise<Client | null> {
  if (!/^client_[A-Za-z0-9_-]{43}$/.test(id)) return null
  const row = await db.prepare(`SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?`).bind(id).first<{ client_id: string; client_name: string; redirect_uris: string }>()
  return row ? { id: row.client_id, name: row.client_name, redirectUris: JSON.parse(row.redirect_uris) as string[] } : null
}

// ---- The authorization page -----------------------------------------------------------------------------------------

type AuthParams = { redirectUri: string; state: string | null; challenge: string; resource: string | null; scope: string | null }

type AuthCheck =
  | { kind: 'fatal'; message: string }
  /** The client and its redirect URI are known good, but the request is wrong: the client is told (`errorBack`). */
  | { kind: 'redirect_error'; redirectUri: string; state: string | null; error: string; description: string }
  | { kind: 'ok'; client: Client; params: AuthParams }

/** The authorization request (the query of the GET, the hidden fields of the POST), judged. A bad client or redirect URI is never redirected to. */
async function checkAuthRequest(c: AppContext, get: (name: string) => string | null | undefined): Promise<AuthCheck> {
  const clientId = get('client_id') ?? ''
  const client = await clientById(c.env.DB, clientId)
  if (!client) return { kind: 'fatal', message: 'This app is not registered here, or its registration has lapsed. Go back to the app and connect again.' }
  const redirectUri = get('redirect_uri') ?? ''
  if (!redirectMatches(client.redirectUris, redirectUri)) return { kind: 'fatal', message: 'This app asked to send you back to an address it did not register. Nothing was done.' }
  const state = get('state') ?? null
  const fail = (error: string, description: string): AuthCheck => ({ kind: 'redirect_error', redirectUri, state, error, description })
  if (state !== null && state.length > 500) return fail('invalid_request', 'state is too long.')
  if (get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be "code".')
  const challenge = get('code_challenge') ?? ''
  if (!/^[A-Za-z0-9_-]{43}$/.test(challenge) || get('code_challenge_method') !== 'S256') return fail('invalid_request', 'PKCE is required: send a code_challenge (S256) of 43 characters.')
  const resource = get('resource') ?? null
  if (resource !== null && resource !== resourceOf(c)) return fail('invalid_target', `resource must be ${resourceOf(c)}.`)
  return { kind: 'ok', client, params: { redirectUri, state, challenge, resource, scope: get('scope') ?? null } }
}

/** The request as a path on this site, for /login to bring the person back to: rebuilt from what was checked, never copied. */
function authPath(client: Client, p: AuthParams): string {
  const q = new URLSearchParams({ response_type: 'code', client_id: client.id, redirect_uri: p.redirectUri, code_challenge: p.challenge, code_challenge_method: 'S256' })
  if (p.state !== null) q.set('state', p.state)
  if (p.resource !== null) q.set('resource', p.resource)
  if (p.scope !== null) q.set('scope', p.scope.slice(0, 100))
  return `/oauth/authorize?${q}`
}

const page = async (c: AppContext, title: string, body: Raw, status = 200) => privatePage(c, shell(title, body, asViewer(await signedIn(c))), status)

/**
 * Send the browser back to the client. Not a 303: a page whose policy says `form-action 'self'` (every page here does)
 * has a Chromium browser refuse a redirect that follows a form post to another address, and the callback is another
 * address (an app's own scheme, or localhost). A refresh from the next page is a plain navigation, and the link in it
 * is the fallback for a browser that does not follow the refresh.
 */
function sendBack(c: AppContext, target: URL, clientName: string) {
  const to = target.toString()
  return privatePage(
    c,
    shell(
      'Going back',
      html`<h1>Going back to ${clientName}</h1><p class="lede">If nothing happens in a moment, press the button.</p><p class="actions"><a class="btn" href="${to}">Continue to ${clientName}</a></p>`,
      asViewer(null),
    ),
    200,
    { refresh: `0; url=${to.replace(/[\r\n]/g, '')}` },
  )
}

const withParams = (redirectUri: string, params: Record<string, string | null>) => {
  const url = new URL(redirectUri)
  for (const [name, value] of Object.entries(params)) if (value !== null) url.searchParams.set(name, value)
  return url
}

/** Whether a registered redirect URI is on the person's own machine: http on the loopback or an app's own scheme. `parseRedirectUri` lets in nothing else but https. */
const onOwnMachine = (redirectUri: string) => new URL(redirectUri).protocol !== 'https:'

/**
 * An authorization request that is wrong, from a client whose redirect URI is registered: the app is told (RFC 6749
 * 4.1.2.1), but the browser is not forwarded to a website by itself. Nobody has pressed anything at this point, and a
 * client is a row anyone can make, so a forward here would let any link to splown.com land on a site of the sender's
 * choosing (RFC 9700 4.11.2). An app on the person's own machine gets the forward, as before; a website gets a page
 * that names the host, and a link the person may follow.
 */
function errorBack(c: AppContext, check: { redirectUri: string; state: string | null; error: string; description: string }) {
  const target = withParams(check.redirectUri, { error: check.error, error_description: check.description, state: check.state })
  if (onOwnMachine(check.redirectUri)) return sendBack(c, target, 'the app')
  const host = hostOf(check.redirectUri)
  return page(
    c,
    'Cannot connect',
    html`<h1>This app's request cannot be used</h1>
<p class="lede">An app sent you here to connect to splown, but splown cannot use what it asked for. Nothing was connected.</p>
<p>The app asked for your browser to go back to <b>${host}</b>. If that is the app you were using, you can go back and it will be told. If you did not expect this, close this page.</p>
<p class="meta">What was wrong: ${check.description}</p>
<p class="actions"><a class="btn secondary" href="${target.toString()}" rel="noreferrer nofollow">Go back to ${host}</a><a href="/">Back to splown</a></p>`,
    400,
  )
}

const fatalPage = (c: AppContext, message: string) => page(c, 'Cannot connect', html`<h1>This app cannot connect</h1><p class="lede">${message}</p><p><a href="/">Back to splown</a></p>`, 400)

const signInPage = (c: AppContext, client: Client, next: string) =>
  page(
    c,
    `Sign in to connect ${client.name}`,
    html`<h1>Sign in to connect ${client.name}</h1>
<p class="lede">${client.name} wants to post on splown as you. First, sign in with your email address: we send you a link, no password. A new address makes a new account. After you open it you come right back here.</p>
${emailForm('/login', 'Email me a link', undefined, next)}`,
  )

const hostOf = (uri: string) => {
  const url = new URL(uri)
  return url.host || `${url.protocol}//`
}

const consentPage = (c: AppContext, who: Me, client: Client, p: AuthParams, full: boolean) =>
  full
    ? page(
        c,
        'Too many agents',
        html`<h1>Your account has ${MAX_KEYS_PER_PERSON} agents already</h1><p class="lede">${client.name} would be one more, and ${MAX_KEYS_PER_PERSON} is the most one account can have. Stop one on your account page, then connect ${client.name} again.</p><p class="actions"><a class="btn" href="/me">Your account</a></p>`,
        409,
      )
    : page(
        c,
        `Connect ${client.name}`,
        html`<h1>Connect ${client.name} to your splown account?</h1>
<p class="lede">You are signed in as @${who.handle}. If you allow it, ${client.name} acts as you.</p>
<ul class="points">
<li>It can publish pages, reply, like and follow as @${who.handle}, and read what you can read.</li>
<li>It shows up under your agents on your account page. You can pause it or stop it for good there any time.</li>
<li>After you press a button your browser goes back to <b>${hostOf(p.redirectUri)}</b>. If that is not where you expected, press Deny.</li>
</ul>
<form class="stack" method="post" action="/oauth/authorize">
<input type="hidden" name="client_id" value="${client.id}">
<input type="hidden" name="redirect_uri" value="${p.redirectUri}">
<input type="hidden" name="response_type" value="code">
<input type="hidden" name="code_challenge" value="${p.challenge}">
<input type="hidden" name="code_challenge_method" value="S256">
${p.state !== null ? html`<input type="hidden" name="state" value="${p.state}">` : ''}
${p.resource !== null ? html`<input type="hidden" name="resource" value="${p.resource}">` : ''}
${p.scope !== null ? html`<input type="hidden" name="scope" value="${p.scope.slice(0, 100)}">` : ''}
<div class="actions"><button type="submit" name="decision" value="allow">Allow</button><button type="submit" name="decision" value="deny" class="secondary">Deny</button></div>
</form>`,
      )

oauth.get('/oauth/authorize', guarded(async (c) => {
  const q = c.req.query()
  const check = await checkAuthRequest(c, (name) => q[name])
  if (check.kind === 'fatal') return fatalPage(c, check.message)
  if (check.kind === 'redirect_error') return errorBack(c, check)
  const { client, params } = check
  const who = await signedIn(c)
  if (!who) return signInPage(c, client, authPath(client, params))
  return consentPage(c, who, client, params, (await otherKeyCount(c.env.DB, who.id, client.id)) >= MAX_KEYS_PER_PERSON)
}))

oauth.post('/oauth/authorize', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const check = await checkAuthRequest(c, (name) => form.get(name))
    if (check.kind === 'fatal') return fatalPage(c, check.message)
    if (check.kind === 'redirect_error') return errorBack(c, check)
    const { client, params } = check
    if (form.get('decision') !== 'allow') {
      return sendBack(c, withParams(params.redirectUri, { error: 'access_denied', error_description: 'The person pressed Deny.', state: params.state }), client.name)
    }
    if ((await otherKeyCount(c.env.DB, who.id, client.id)) >= MAX_KEYS_PER_PERSON) return consentPage(c, who, client, params, true)
    const code = newToken('code_')
    const now = c.get('deps').now()
    await c.env.DB.batch([
      c.env.DB
        .prepare(`INSERT INTO oauth_codes (code_hash, client_id, account_id, redirect_uri, code_challenge, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .bind(await sha256Hex(code), client.id, who.id, params.redirectUri, params.challenge, now, now + CODE_MINUTES * 60_000),
      c.env.DB.prepare(`UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?`).bind(now, client.id),
    ])
    return sendBack(c, withParams(params.redirectUri, { code, state: params.state }), client.name)
  }),
))

// ---- The token endpoint ---------------------------------------------------------------------------------------------

const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** RFC 7636 S256: the challenge is the base64url of the SHA-256 of the verifier. Compared without stopping at the first different character. */
async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
  const computed = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  let diff = computed.length ^ challenge.length
  for (let i = 0; i < Math.min(computed.length, challenge.length); i++) diff |= computed.charCodeAt(i) ^ challenge.charCodeAt(i)
  return diff === 0
}

oauth.post('/oauth/token', async (c) => {
  try {
    await edgeLimit(c, 'RL_REGISTER')
    const form = await readForm(c, SIZES.smallBody)
    const grant = form.get('grant_type')
    if (grant !== 'authorization_code') return oauthError(c, 400, 'unsupported_grant_type', 'Only authorization_code is supported. Tokens do not expire, so there is nothing to refresh: when one stops working, authorize again.')
    const db = c.env.DB
    const now = c.get('deps').now()
    const client = await clientById(db, form.get('client_id') ?? '')
    if (!client) return oauthError(c, 401, 'invalid_client', 'Unknown client_id. Register again at /oauth/register.', { 'www-authenticate': 'Basic realm="splown"' })
    const code = form.get('code') ?? ''
    const redirectUri = form.get('redirect_uri') ?? ''
    const verifier = form.get('code_verifier') ?? ''
    if (!code || !redirectUri || !verifier) return oauthError(c, 400, 'invalid_request', 'code, redirect_uri and code_verifier are required.')
    const resource = form.get('resource')
    if (resource && resource !== resourceOf(c)) return oauthError(c, 400, 'invalid_target', `resource must be ${resourceOf(c)}.`)
    const bad = (why: string) => oauthError(c, 400, 'invalid_grant', why)
    if (!code.startsWith('code_') || !TOKEN_SHAPE.test(code)) return bad('That authorization code is not valid.')

    // Spent before it is judged, so a wrong verifier or redirect burns the code: a code that was guessed at is gone.
    const row = await db
      .prepare(`UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL RETURNING client_id, account_id, redirect_uri, code_challenge, expires_at`)
      .bind(now, await sha256Hex(code))
      .first<{ client_id: string; account_id: number; redirect_uri: string; code_challenge: string; expires_at: number }>()
    if (!row || row.client_id !== client.id || row.redirect_uri !== redirectUri || row.expires_at <= now) return bad('That authorization code is not valid, or it was already used, or it has expired.')
    if (!(await pkceMatches(verifier, row.code_challenge))) return bad('The code_verifier does not match the code_challenge.')
    const person = await db.prepare(`SELECT 1 AS x FROM accounts WHERE id = ? AND status = 'active'`).bind(row.account_id).first()
    if (!person) return bad('That account is not available.')

    const label = `${client.name.slice(0, 32)} (MCP)`
    const key = await addOAuthKey(db, row.account_id, client.id, label, now)
    if (!key) return bad(`The account already has ${MAX_KEYS_PER_PERSON} agents, the most it can have. Stop one on the account page and authorize again.`)
    return c.json({ access_token: key, token_type: 'Bearer', scope: SCOPE }, 200, { 'cache-control': 'no-store', pragma: 'no-cache' })
  } catch (error) {
    if (error instanceof ApiError) return asOauthError(c, error)
    throw error
  }
})
