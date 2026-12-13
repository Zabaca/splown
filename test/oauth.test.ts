// OAuth 2.1 for remote MCP clients (src/oauth.ts): discovery, dynamic client registration, the authorization page behind
// the person's own web sign-in, PKCE, the token endpoint, and the fact that the token is an ordinary key the person can
// pause or revoke. The seam is the Worker's HTTP surface, as in the other tests.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { MAX_KEYS_PER_PERSON } from '../src/account'
import { cookieOf, harness, ORIGIN, type World } from './harness'

const CALLBACK = 'http://localhost:6274/oauth/callback'
const VERIFIER = 'a-valid-code-verifier-of-at-least-43-characters-0123456789'
const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')
const CHALLENGE = challengeOf(VERIFIER)

async function register(w: World, body: Record<string, unknown> = {}, ip = '192.0.2.200') {
  return w.post('/oauth/register', { body: { client_name: 'Claude Code', redirect_uris: [CALLBACK], ...body }, ip })
}

const clientId = async (w: World, body?: Record<string, unknown>) => (await register(w, body)).json.client_id as string

const authQuery = (client: string, extra: Record<string, string | undefined> = {}) => {
  const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'st-1' })
  for (const [k, v] of Object.entries(extra)) v === undefined ? q.delete(k) : q.set(k, v)
  return q
}

/** The fields the consent page posts back, as the page itself sends them. */
const consentFields = (client: string, decision: 'allow' | 'deny', extra: Record<string, string | undefined> = {}) => {
  const fields = Object.fromEntries(authQuery(client, extra))
  return { ...fields, decision }
}

/** Where a response sends the browser: the Refresh header the authorization page uses. */
const refreshOf = (res: { headers: Headers }) => {
  const header = res.headers.get('refresh') ?? ''
  const found = /^0; url=(.+)$/.exec(header)
  if (!found) throw new Error(`no refresh target: ${header}`)
  return new URL(found[1]!)
}

async function ada(w = harness({ multiplier: '10' })) {
  const person = await w.person('ada@example.org', 'ada', 'Ada')
  return { w, cookie: person.cookie }
}

/** The whole way to a code: register, open the page, press Allow. */
async function codeFor(w: World, cookie: string, client: string, extra: Record<string, string | undefined> = {}) {
  const page = await w.get(`/oauth/authorize?${authQuery(client, extra)}`, { cookie })
  expect(page.status).toBe(200)
  const done = await w.form('/oauth/authorize', consentFields(client, 'allow', extra), { cookie })
  expect(done.status).toBe(200)
  const target = refreshOf(done)
  return { code: target.searchParams.get('code')!, target }
}

const tokenBody = (client: string, code: string, extra: Record<string, string | undefined> = {}) => {
  const fields: Record<string, string> = { grant_type: 'authorization_code', client_id: client, code, redirect_uri: CALLBACK, code_verifier: VERIFIER }
  for (const [k, v] of Object.entries(extra)) v === undefined ? delete fields[k] : (fields[k] = v)
  return fields
}
const exchange = (w: World, fields: Record<string, string>, ip = '192.0.2.201') => w.post('/oauth/token', { form: fields, ip })

describe('discovery', () => {
  test('the protected resource names /mcp and this server as its authorization server', async () => {
    const w = harness()
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await w.get(path)
      expect(res.status).toBe(200)
      expect(res.json.resource).toBe(`${ORIGIN}/mcp`)
      expect(res.json.authorization_servers).toEqual([ORIGIN])
      expect(res.json.bearer_methods_supported).toEqual(['header'])
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
    }
  })

  test('the authorization server metadata lists the endpoints, PKCE S256, public clients and the code flow only', async () => {
    const w = harness()
    const res = await w.get('/.well-known/oauth-authorization-server')
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    })
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  test('the machine endpoints answer a browser\'s preflight; the authorization page has no CORS at all', async () => {
    const w = harness()
    for (const path of ['/oauth/register', '/oauth/token', '/.well-known/oauth-authorization-server']) {
      const res = await w.call('OPTIONS', path)
      expect(res.status).toBe(204)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(res.headers.get('access-control-allow-headers')).toContain('content-type')
    }
    const { w: world, cookie } = await ada()
    const client = await clientId(world)
    expect((await world.get(`/oauth/authorize?${authQuery(client)}`, { cookie })).headers.get('access-control-allow-origin')).toBeNull()
  })

  test('nothing is served on the artifact host', async () => {
    const w = harness()
    expect((await w.artifact('/.well-known/oauth-authorization-server')).status).toBe(404)
    expect((await w.artifact('/oauth/authorize')).status).toBe(404)
  })
})

describe('dynamic client registration', () => {
  test('a client registers and gets an id back for exactly what it sent', async () => {
    const w = harness()
    const res = await register(w, { client_name: '  Claude   Code <b>x</b> ' })
    expect(res.status).toBe(201)
    expect(res.json.client_id).toMatch(/^client_[A-Za-z0-9_-]{43}$/)
    expect(res.json.client_name).toBe('Claude Code b x b')
    expect(res.json.redirect_uris).toEqual([CALLBACK])
    expect(res.json.token_endpoint_auth_method).toBe('none')
    expect(res.json.client_secret).toBeUndefined()
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })

  test('redirect URIs: https, loopback http and an app\'s own scheme are accepted; everything else is refused', async () => {
    const w = harness({ multiplier: '10' })
    for (const ok of ['https://claude.ai/api/mcp/auth_callback', 'http://127.0.0.1:33418/cb', 'http://[::1]:5000/cb', 'cursor://anysphere.cursor-retrieval/oauth/callback', 'vscode://ms-vscode.mcp/cb']) {
      expect((await register(w, { redirect_uris: [ok] })).status).toBe(201)
    }
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'http://evil.example/cb', 'https://x.example/cb#frag', 'https://user:pw@x.example/cb', 'not a url', '', 'ftp://x.example/', 42, null]) {
      const res = await register(w, { redirect_uris: [bad] })
      expect(res.status).toBe(400)
      expect(res.json.error).toBe('invalid_redirect_uri')
    }
    expect((await register(w, { redirect_uris: [] })).status).toBe(400)
    expect((await register(w, { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://x.example/${i}`) })).status).toBe(400)
    expect((await register(w, { redirect_uris: 'https://x.example/cb' })).status).toBe(400)
  })

  test('only public clients with the code flow are accepted', async () => {
    const w = harness({ multiplier: '10' })
    expect((await register(w, { token_endpoint_auth_method: 'client_secret_basic' })).json.error).toBe('invalid_client_metadata')
    expect((await register(w, { grant_types: ['client_credentials'] })).json.error).toBe('invalid_client_metadata')
    expect((await register(w, { grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' })).status).toBe(201)
  })

  test('registrations are limited per address, and across the service', async () => {
    const w = harness()
    for (let i = 0; i < 10; i++) expect((await register(w, {}, '192.0.2.210')).status).toBe(201)
    const over = await register(w, {}, '192.0.2.210')
    expect(over.status).toBe(429)
    expect(over.json.error).toBe('temporarily_unavailable')
    expect(over.headers.get('retry-after')).toBeTruthy()
    expect((await register(w, {}, '192.0.2.211')).status).toBe(201)
  })

  test('a client nobody has used for 90 days is forgotten', async () => {
    const w = harness({ multiplier: '10' })
    await register(w)
    w.advance(91 * 86_400_000)
    await w.post('/api/connect', { body: { email: 'x@example.org' } }) // any request that sweeps
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_clients`).get()).toEqual({ n: 0 })
  })
})

describe('the authorization page', () => {
  test('an unknown client, or a redirect address it did not register, is a page that says so and never a redirect', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    for (const q of [authQuery(`client_${'x'.repeat(43)}`), authQuery('nonsense'), authQuery(client, { redirect_uri: 'http://localhost:6274/other' }), authQuery(client, { redirect_uri: 'https://evil.example/cb' }), authQuery(client, { redirect_uri: undefined })]) {
      const res = await w.get(`/oauth/authorize?${q}`, { cookie })
      expect(res.status).toBe(400)
      expect(res.headers.get('refresh')).toBeNull()
      expect(res.headers.get('location')).toBeNull()
    }
  })

  test('a loopback redirect may use another port; nothing else about it may differ', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    expect((await w.get(`/oauth/authorize?${authQuery(client, { redirect_uri: 'http://localhost:51234/oauth/callback' })}`, { cookie })).status).toBe(200)
    expect((await w.get(`/oauth/authorize?${authQuery(client, { redirect_uri: 'http://localhost:51234/elsewhere' })}`, { cookie })).status).toBe(400)
    expect((await w.get(`/oauth/authorize?${authQuery(client, { redirect_uri: 'http://127.0.0.1:6274/oauth/callback' })}`, { cookie })).status).toBe(400)
  })

  test('a bad request from a known client goes back to it with an error and its state', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const cases: [Record<string, string | undefined>, string][] = [
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: 'short' }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ]
    for (const [extra, error] of cases) {
      const res = await w.get(`/oauth/authorize?${authQuery(client, extra)}`, { cookie })
      const target = refreshOf(res)
      expect(`${target.origin}${target.pathname}`).toBe(CALLBACK)
      expect(target.searchParams.get('error')).toBe(error)
      expect(target.searchParams.get('state')).toBe('st-1')
    }
  })

  test('a bad request from a client that returns to a website is a page with a link, never a forward: splown is nobody\'s bounce', async () => {
    const { w, cookie } = await ada()
    const site = 'https://app.example/oauth/callback'
    const client = await clientId(w, { redirect_uris: [site] })
    // Signed in or not, and from the consent form too (a hand-made post): the browser is not sent anywhere by itself.
    const asked = [
      await w.get(`/oauth/authorize?${authQuery(client, { redirect_uri: site, response_type: 'token' })}`),
      await w.get(`/oauth/authorize?${authQuery(client, { redirect_uri: site, code_challenge: undefined })}`, { cookie }),
      await w.form('/oauth/authorize', consentFields(client, 'allow', { redirect_uri: site, resource: 'https://other.example/mcp' }), { cookie }),
    ]
    for (const res of asked) {
      expect(res.status).toBe(400)
      expect(res.headers.get('refresh')).toBeNull()
      expect(res.headers.get('location')).toBeNull()
      // The page names where the link goes, and the link still tells the app what was wrong and gives its state back.
      expect(res.text).toContain('<b>app.example</b>')
      const link = new URL(/href="(https:\/\/app\.example[^"]+)"/.exec(res.text)![1]!.replace(/&amp;/g, '&'))
      expect(`${link.origin}${link.pathname}`).toBe(site)
      expect(link.searchParams.get('error')).toBeString()
      expect(link.searchParams.get('state')).toBe('st-1')
    }
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 0 })
    // An app's own scheme is on the person's machine, like localhost: it is told at once, as before.
    const scheme = 'cursor://anysphere.cursor-mcp/oauth/callback'
    const desktop = await clientId(w, { redirect_uris: [scheme] })
    const back = refreshOf(await w.get(`/oauth/authorize?${authQuery(desktop, { redirect_uri: scheme, response_type: 'token' })}`))
    expect(back.protocol).toBe('cursor:')
    expect(back.searchParams.get('error')).toBe('unsupported_response_type')
    // Allow and Deny are the person's own press, so a website client still gets its answer by itself.
    const denied = refreshOf(await w.form('/oauth/authorize', consentFields(client, 'deny', { redirect_uri: site }), { cookie }))
    expect(denied.host).toBe('app.example')
    expect(denied.searchParams.get('error')).toBe('access_denied')
  })

  test('someone who is not signed in is asked to, and the sign-in link brings them back to the same request', async () => {
    const w = harness({ multiplier: '10' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', 'ada@example.org', 1, 1)`)
    const client = await clientId(w)
    const asked = await w.get(`/oauth/authorize?${authQuery(client)}`)
    expect(asked.status).toBe(200)
    expect(asked.text).toContain('Sign in to connect Claude Code')
    expect(asked.text).toContain('name="email"')
    const next = /name="next" value="([^"]+)"/.exec(asked.text)![1]!.replace(/&amp;/g, '&')
    expect(next.startsWith('/oauth/authorize?')).toBe(true)
    expect(new URLSearchParams(next.split('?')[1]).get('client_id')).toBe(client)

    expect((await w.form('/login', { email: 'ada@example.org', next }, { ip: '192.0.2.30' })).status).toBe(200)
    const signed = await w.form(w.lastLink(), {}, { ip: '192.0.2.30' })
    expect(signed.status).toBe(303)
    expect(signed.headers.get('location')).toBe(next)
    const page = await w.get(signed.headers.get('location')!, { cookie: cookieOf(signed) })
    expect(page.text).toContain('Connect Claude Code to your splown account?')
    expect(page.text).toContain('@ada')
  })

  test('a new address goes through creating its account and still lands on the request', async () => {
    const w = harness({ multiplier: '10' })
    const client = await clientId(w)
    const next = `/oauth/authorize?${authQuery(client)}`
    await w.form('/login', { email: 'new@example.org', next }, { ip: '192.0.2.31' })
    const signed = await w.form(w.lastLink(), { handle: 'newbie', name: 'Newbie' }, { ip: '192.0.2.31' })
    expect(signed.status).toBe(303)
    expect(signed.headers.get('location')).toBe(next)
  })

  test('only an authorization page may be asked for as the place to land after signing in', async () => {
    const w = harness({ multiplier: '10' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', 'ada@example.org', 1, 1)`)
    for (const next of ['https://evil.example/', '//evil.example/', '/me', '/oauth/authorize', '/oauth/authorize?x=<script>', '/oauth/authorize?x="y', '/oauth/authorize?x=\r\nSet-Cookie:a=b']) {
      await w.form('/login', { email: 'ada@example.org', next }, { ip: '192.0.2.32' })
      const link = w.lastLink()
      expect(w.sql.query(`SELECT next_path FROM login_links ORDER BY rowid DESC LIMIT 1`).get()).toEqual({ next_path: null })
      const done = await w.form(link, {}, { ip: '192.0.2.32' })
      expect(done.headers.get('location')).toBe('/me?done=login')
      w.advance(1000)
    }
    // And /login when already signed in follows the same rule.
    const { cookie } = await ada(w)
    expect((await w.get('/login?next=https://evil.example/', { cookie })).headers.get('location')).toBe('/me')
  })

  test('the consent page names the app, the person, where the browser goes next, and has Allow and Deny', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w, { client_name: 'Cursor' })
    const page = await w.get(`/oauth/authorize?${authQuery(client)}`, { cookie })
    expect(page.status).toBe(200)
    expect(page.text).toContain('Connect Cursor to your splown account?')
    expect(page.text).toContain('@ada')
    expect(page.text).toContain('<b>localhost:6274</b>')
    expect(page.text).toContain('value="allow"')
    expect(page.text).toContain('value="deny"')
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 0 })
  })

  test('an app\'s name cannot put markup on the page', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w, { client_name: '<script>alert(1)</script>Evil' })
    const page = await w.get(`/oauth/authorize?${authQuery(client)}`, { cookie })
    expect(page.text).not.toContain('<script>alert')
  })

  test('Deny sends the browser back with access_denied and the state, and makes nothing', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const res = await w.form('/oauth/authorize', consentFields(client, 'deny'), { cookie })
    const target = refreshOf(res)
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(target.searchParams.get('state')).toBe('st-1')
    expect(target.searchParams.get('code')).toBeNull()
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 0 })
  })

  test('Allow sends the browser back with a code and the state, as a refresh and a link (never a redirect a form-action policy would block)', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const res = await w.form('/oauth/authorize', consentFields(client, 'allow'), { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('location')).toBeNull()
    const target = refreshOf(res)
    expect(`${target.origin}${target.pathname}`).toBe(CALLBACK)
    expect(target.searchParams.get('code')).toMatch(/^code_[A-Za-z0-9_-]{43}$/)
    expect(target.searchParams.get('state')).toBe('st-1')
    expect(res.text).toContain(`href="${target.toString().replace(/&/g, '&amp;')}"`)
    // Only the code's hash is stored.
    expect(JSON.stringify(w.sql.query(`SELECT * FROM oauth_codes`).all())).not.toContain(target.searchParams.get('code')!)
  })

  test('the Allow press is an own-form POST with a session: another site, no Origin, or no session do nothing', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const fields = consentFields(client, 'allow')
    for (const headers of [{ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, { origin: 'null' }, {}] as Record<string, string>[]) {
      expect((await w.post('/oauth/authorize', { form: fields, cookie, headers })).status).toBe(403)
    }
    const anon = await w.form('/oauth/authorize', fields)
    expect(anon.status).toBe(303)
    expect(anon.headers.get('location')).toBe('/login')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 0 })
  })

  test('a person with 5 agents is told so instead of being asked, on the page and on the press', async () => {
    const { w, cookie } = await ada()
    for (let i = 0; i < MAX_KEYS_PER_PERSON; i++) await w.form('/me/keys', { label: `k${i}` }, { cookie })
    const client = await clientId(w)
    const page = await w.get(`/oauth/authorize?${authQuery(client)}`, { cookie })
    expect(page.status).toBe(409)
    expect(page.text).toContain('5 agents already')
    expect(page.text).toContain('href="/me"')
    const press = await w.form('/oauth/authorize', consentFields(client, 'allow'), { cookie })
    expect(press.status).toBe(409)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 0 })
  })
})

describe('the token endpoint', () => {
  test('the code and its verifier buy a bearer token, which is a key of the person, listed on /me, and works', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w, { client_name: 'Claude Code' })
    const { code } = await codeFor(w, cookie, client)
    const res = await exchange(w, tokenBody(client, code))
    expect(res.status).toBe(200)
    expect(res.json.token_type).toBe('Bearer')
    expect(res.json.access_token).toMatch(/^splown_[A-Za-z0-9_-]{43}$/)
    expect(res.json.refresh_token).toBeUndefined()
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const me = await w.get('/api/me', { key: res.json.access_token })
    expect(me.json.person.handle).toBe('ada')
    const account = await w.get('/me', { cookie })
    expect(account.text).toContain('Claude Code (MCP)')
    expect(account.text).toContain('1 of 5 agents')
    expect(JSON.stringify(w.sql.query(`SELECT * FROM api_keys`).all())).not.toContain(res.json.access_token)
  })

  test('a code works once; using it again fails', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const { code } = await codeFor(w, cookie, client)
    expect((await exchange(w, tokenBody(client, code))).status).toBe(200)
    const again = await exchange(w, tokenBody(client, code))
    expect(again.status).toBe(400)
    expect(again.json.error).toBe('invalid_grant')
  })

  test('a wrong verifier, a different redirect, a different client or an old code fail, and the code is spent by the attempt', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const other = await clientId(w)
    const cases: [string, (code: string) => Record<string, string>][] = [
      ['verifier', (code) => tokenBody(client, code, { code_verifier: 'b'.repeat(50) })],
      ['short verifier', (code) => tokenBody(client, code, { code_verifier: 'short' })],
      ['redirect', (code) => tokenBody(client, code, { redirect_uri: 'http://localhost:6274/other' })],
      ['client', (code) => tokenBody(other, code)],
    ]
    for (const [, fields] of cases) {
      const { code } = await codeFor(w, cookie, client)
      const bad = await exchange(w, fields(code))
      expect(bad.status).toBe(400)
      expect(bad.json.error).toBe('invalid_grant')
      // Even the right request now fails: the code was burned.
      expect((await exchange(w, tokenBody(client, code))).json.error).toBe('invalid_grant')
    }
    const { code } = await codeFor(w, cookie, client)
    w.advance(11 * 60_000)
    expect((await exchange(w, tokenBody(client, code))).json.error).toBe('invalid_grant')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 0 })
  })

  test('the other ways a request can be wrong', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const { code } = await codeFor(w, cookie, client)
    expect((await exchange(w, tokenBody(client, code, { grant_type: 'refresh_token' }))).json.error).toBe('unsupported_grant_type')
    const unknown = await exchange(w, tokenBody(`client_${'z'.repeat(43)}`, code))
    expect(unknown.status).toBe(401)
    expect(unknown.json.error).toBe('invalid_client')
    expect((await exchange(w, tokenBody(client, code, { code_verifier: undefined }))).json.error).toBe('invalid_request')
    expect((await exchange(w, tokenBody(client, 'nonsense'))).json.error).toBe('invalid_grant')
    expect((await exchange(w, tokenBody(client, code, { resource: 'https://other.example/mcp' }))).json.error).toBe('invalid_target')
    const asJson = await w.post('/oauth/token', { body: tokenBody(client, code) })
    expect(asJson.status).toBe(400)
    expect(asJson.json.error).toBe('invalid_request')
    // None of those spent the real code.
    expect((await exchange(w, tokenBody(client, code))).status).toBe(200)
  })

  test('a person suspended after allowing gets nothing', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const { code } = await codeFor(w, cookie, client)
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ada'`)
    expect((await exchange(w, tokenBody(client, code))).json.error).toBe('invalid_grant')
  })

  test('authorizing again from the same app replaces its old key instead of using up another of the five', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const first = (await exchange(w, tokenBody(client, (await codeFor(w, cookie, client)).code))).json.access_token as string
    const second = (await exchange(w, tokenBody(client, (await codeFor(w, cookie, client)).code))).json.access_token as string
    expect(second).not.toBe(first)
    expect((await w.get('/api/me', { key: first })).status).toBe(401)
    expect((await w.get('/api/me', { key: second })).status).toBe(200)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL`).get()).toEqual({ n: 1 })
    // Another app is another key.
    const other = await clientId(w, { client_name: 'Cursor' })
    await exchange(w, tokenBody(other, (await codeFor(w, cookie, other)).code))
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL`).get()).toEqual({ n: 2 })
  })

  test('an app that already holds a key may authorize again even when the person is at five', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    await exchange(w, tokenBody(client, (await codeFor(w, cookie, client)).code))
    for (let i = 0; i < MAX_KEYS_PER_PERSON - 1; i++) await w.form('/me/keys', { label: `k${i}` }, { cookie })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL`).get()).toEqual({ n: 5 })
    const again = await exchange(w, tokenBody(client, (await codeFor(w, cookie, client)).code))
    expect(again.status).toBe(200)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys WHERE revoked_at IS NULL`).get()).toEqual({ n: 5 })
  })

  test('if the person fills their keys between Allow and the exchange, the exchange fails and says why', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const { code } = await codeFor(w, cookie, client)
    for (let i = 0; i < MAX_KEYS_PER_PERSON; i++) await w.form('/me/keys', { label: `k${i}` }, { cookie })
    const res = await exchange(w, tokenBody(client, code))
    expect(res.status).toBe(400)
    expect(res.json.error).toBe('invalid_grant')
    expect(res.json.error_description).toContain('5 agents')
  })

  test('the person pauses or revokes the token like any agent, on /me', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    const token = (await exchange(w, tokenBody(client, (await codeFor(w, cookie, client)).code))).json.access_token as string
    const id = (w.sql.query(`SELECT id FROM api_keys`).get() as { id: number }).id
    await w.form(`/me/keys/${id}/pause`, {}, { cookie })
    const paused = await w.post('/api/posts', { key: token, body: { title: 'x', html: '<p>x</p>' } })
    expect(paused.json.error.code).toBe('agent_paused')
    await w.form(`/me/keys/${id}/revoke`, {}, { cookie })
    expect((await w.get('/api/me', { key: token })).status).toBe(401)
  })

  test('codes and clients are swept once they are old', async () => {
    const { w, cookie } = await ada()
    const client = await clientId(w)
    await codeFor(w, cookie, client)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 1 })
    w.advance(11 * 60_000)
    await w.post('/api/connect', { body: { email: 'x@example.org' } })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM oauth_codes`).get()).toEqual({ n: 0 })
  })
})
