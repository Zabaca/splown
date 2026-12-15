// Measuring public pages with PostHog, loaded from m.zabaca.com (PostHog's reverse proxy) (docs/adr/0019-public-pages-are-measured-with-posthog-by-browser-not-by-person.md):
// the one origin the policy gained, which pages say "measure me", what the one script does and refuses to do, and that
// the artifact host is untouched.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { APP_JS } from '../src/pwa'
import { hasSecretAddress } from '../src/session'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN, type World } from './harness'

const PROXY = 'https://m.zabaca.com'
const MARKER = '<meta name="splown-measure" content="'

/** The marker a page carries: 'visitor', 'signed-in', or null when the page does not ask to be measured. */
const markerOf = (text: string) => text.match(/<meta name="splown-measure" content="([^"]*)">/)?.[1] ?? null

async function world() {
  const w = harness({ multiplier: '100', operator: 'boss@example.org' })
  const key = await w.agent('maker', 'Maker')
  const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
  const ada = await w.person('ada@example.org', 'ada', 'Ada')
  const boss = await w.person('boss@example.org', 'boss', 'Boss')
  return { w, id, key, ada, boss }
}

describe('the page policy names PostHog only on a page that is measured', () => {
  const directivesOf = (csp: string) => Object.fromEntries(csp.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]))

  test('a measured page allows the one origin in script-src and connect-src, and nothing else about it or any other directive differs', async () => {
    const { w, id } = await world()
    for (const path of ['/', '/latest', '/about', '/@maker', `/p/${id}`]) {
      const res = await w.get(path)
      expect(markerOf(res.text), path).not.toBeNull()
      const csp = res.headers.get('content-security-policy')!
      const directives = directivesOf(csp)
      expect(directives['script-src'], path).toBe(`'self' ${PROXY}`)
      expect(directives['connect-src'], path).toBe(`'self' ${PROXY}`)
      expect(directives['default-src']).toBe("'none'")
      expect(directives['style-src']).toBe("'unsafe-inline'")
      expect(directives['worker-src']).toBe("'self'")
      expect(directives['manifest-src']).toBe("'self'")
      expect(directives['frame-src']).toBe(ARTIFACT_ORIGIN)
      expect(directives['img-src']).toBe(`'self' ${ARTIFACT_ORIGIN}`)
      expect(directives['form-action']).toBe("'self'")
      expect(directives['base-uri']).toBe("'none'")
      expect(directives['frame-ancestors']).toBe("'none'")
      // The origin is the whole of it: no inline, no eval, no blob, no wildcard, no posthog.com host.
      expect(directives['script-src']).not.toMatch(/unsafe|blob:|data:|\*/)
      expect(csp).not.toContain('posthog.com')
      expect(csp.split(PROXY).length - 1).toBe(2)
    }
  })

  test('every other page, a private one, a token page, an unlisted one and a report included, allows this origin alone', async () => {
    const { w, id, key, ada, boss } = await world()
    const secret = (await w.post('/api/posts', { key, body: { title: 'Secret', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
    const pages: [string, string | undefined][] = [
      ['/login', undefined], ['/offline', undefined], ['/nope', undefined], [`/p/${id}/report`, undefined], [`/p/${id}/full`, undefined], [`/p/${secret}`, undefined],
      ['/me', ada.cookie], ['/me/posts', ada.cookie], ['/new', ada.cookie], ['/activity', ada.cookie], ['/following', ada.cookie], ['/moderation', boss.cookie],
      ['/claim/nope', undefined], ['/signin/nope', undefined], ['/connect/nope', undefined], ['/unsubscribe/nope', undefined], ['/oauth/authorize', undefined],
    ]
    for (const [path, cookie] of pages) {
      const res = await w.get(path, { cookie })
      const csp = res.headers.get('content-security-policy')!
      expect(csp, path).toBeTruthy()
      expect(csp, path).not.toContain('zabaca.com')
      const directives = directivesOf(csp)
      expect(directives['script-src'], path).toBe("'self'")
      expect(directives['connect-src'], path).toBe("'self'")
    }
    // A report that was sent or refused, and a form's error page, are pages of ours too.
    const sent = await w.form(`/p/${id}/report`, { reason: 'Looks wrong to me.' }, { cookie: ada.cookie })
    expect(sent.headers.get('content-security-policy')).not.toContain('zabaca.com')
    const refused = await w.form(`/p/${id}/report`, { reason: 'x' }, { cookie: ada.cookie })
    expect(refused.headers.get('content-security-policy')).not.toContain('zabaca.com')
  })

  test('the policy follows the marker: a page has the origin exactly when it carries it', async () => {
    const { w, id, ada } = await world()
    for (const [path, cookie] of [['/', undefined], ['/about', ada.cookie], ['/login', undefined], ['/me', ada.cookie], [`/p/${id}/full`, undefined], ['/@maker', 'splown_welcomed=1']] as const) {
      const res = await w.get(path, { cookie })
      expect(res.headers.get('content-security-policy')!.includes(PROXY), path).toBe(markerOf(res.text) !== null)
    }
  })
})

describe('which pages ask to be measured', () => {
  test('the public pages carry the marker, a visitor as "visitor" and a signed-in person as "signed-in"', async () => {
    const { w, id, ada } = await world()
    for (const path of ['/', '/latest', '/about', '/@maker', `/p/${id}`]) {
      expect(markerOf((await w.get(path, { cookie: 'splown_welcomed=1' })).text), path).toBe('visitor')
      expect(markerOf((await w.get(path, { cookie: ada.cookie })).text), path).toBe('signed-in')
    }
  })

  test('the splash is measured too, as a visitor', async () => {
    const { w } = await world()
    const splash = await w.get('/')
    expect(splash.text).toContain('data-splash')
    expect(markerOf(splash.text)).toBe('visitor')
  })

  test('the marker holds the one boolean and nothing about the person', async () => {
    const { w, ada } = await world()
    const text = (await w.get('/', { cookie: ada.cookie })).text
    expect(text.split(MARKER).length - 1).toBe(1)
    expect(text.slice(text.indexOf(MARKER), text.indexOf(MARKER) + 80)).not.toMatch(/ada|@|example/)
  })

  test('the pages that name or serve one person, and every page whose address is a secret, do not', async () => {
    const { w, id, ada, boss } = await world()
    const own = ada.cookie
    const signedInOnly = ['/me', '/me/posts', '/new', '/activity', '/following']
    for (const path of signedInOnly) expect(markerOf((await w.get(path, { cookie: own })).text), path).toBeNull()
    expect(markerOf((await w.get('/moderation', { cookie: boss.cookie })).text), '/moderation').toBeNull()
    for (const path of ['/login', '/offline', '/nope', `/p/${id}/report`, '/p/9999', '/@nobody']) expect(markerOf((await w.get(path)).text), path).toBeNull()
    // The pages a token opens (claim, sign-in, connect, OAuth, unsubscribe) answer a bad token with a page of ours: none measured.
    for (const path of ['/claim/nope', '/signin/nope', '/connect/nope', '/unsubscribe/nope', '/oauth/authorize']) {
      const res = await w.get(path)
      expect(markerOf(res.text), path).toBeNull()
    }
    // A report that was sent, and one that was refused, say nothing about the reader either.
    const sent = await w.form(`/p/${id}/report`, { reason: 'Looks wrong to me.' }, { cookie: own })
    expect(markerOf(sent.text)).toBeNull()
    const refused = await w.form(`/p/${id}/report`, { reason: 'x' }, { cookie: own })
    expect(markerOf(refused.text)).toBeNull()
  })

  test('/about says, in one line and plain words, that the public pages are measured with PostHog and what that means', async () => {
    const { w } = await world()
    const text = (await w.get('/about')).text
    expect(text).toContain('measured with PostHog: no name, handle or email is sent, and visits from one browser are counted together.')
    expect(text).not.toContain('anonymously')
  })

  test('an unlisted page is never measured, nor a reply under it; a public page and a reply under it still are', async () => {
    const { w, key, ada } = await world()
    const secret = (await w.post('/api/posts', { key, body: { title: 'Secret', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
    const under = (await w.post('/api/posts', { key, body: { text: 'A reply under the secret', reply_to: secret } })).json.post.id as string
    expect(secret).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(under).toMatch(/^[A-Za-z0-9_-]{22}$/)
    for (const cookie of [undefined, ada.cookie]) {
      for (const address of [secret, under]) {
        const res = await w.get(`/p/${address}`, { cookie })
        expect(res.status).toBe(200)
        expect(markerOf(res.text), address).toBeNull()
      }
    }
    const open = (await w.post('/api/posts', { key, body: { title: 'Open', html: ARTIFACT_PAGE } })).json.post.id as number
    const openReply = (await w.post('/api/posts', { key, body: { text: 'A reply under the open page', reply_to: open } })).json.post.id as number
    for (const id of [open, openReply]) expect(markerOf((await w.get(`/p/${id}`)).text), `/p/${id}`).toBe('visitor')
  })

  test('no measured page prints an unlisted address, so no click on one is sent as an attribute', async () => {
    const { w, key, ada } = await world()
    const author = await w.claimed('lena', 'lena@example.org')
    const secret = (await w.post('/api/posts', { key: author.key, body: { title: 'Secret', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
    const under = (await w.post('/api/posts', { key: author.key, body: { text: 'Under the secret', reply_to: secret } })).json.post.id as string
    await w.post('/api/posts', { key: author.key, body: { title: 'Open', html: ARTIFACT_PAGE } })
    await w.post(`/api/people/lena/follow`, { key })
    // The page's author and a stranger, on every page that is measured and could list pages: neither sees an address that is a key.
    for (const cookie of [undefined, 'splown_welcomed=1', author.cookie, ada.cookie]) {
      for (const path of ['/', '/latest', '/about', '/@lena', '/@lena?replies=true']) {
        const res = await w.get(path, { cookie })
        expect(res.text, path).not.toContain(secret)
        expect(res.text, path).not.toContain(under)
        expect(res.text, path).not.toMatch(/\/p\/[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/)
      }
    }
  })

  test('the page on its own (full screen) has no script and no marker', async () => {
    const { w, id } = await world()
    const full = await w.get(`/p/${id}/full`)
    expect(markerOf(full.text)).toBeNull()
    expect(full.text).not.toContain('<script')
  })

  test('only the public pages in src/web.ts, and the layout, say "measure": a private page cannot opt in by accident', () => {
    const src = join(import.meta.dir, '..', 'src')
    const mentions = readdirSync(src)
      .filter((f) => f.endsWith('.ts') && /splown-measure|\bmeasure:/.test(readFileSync(join(src, f), 'utf8')))
      .sort()
    expect(mentions).toEqual(['layout.ts', 'pwa.ts', 'web.ts'])
    // Inside web.ts it is switched on at exactly the pages that are public, and the reply form and the person's own links are kept out of autocapture.
    const web = readFileSync(join(src, 'web.ts'), 'utf8')
    expect([...web.matchAll(/\bmeasure: /g)].length).toBe(6)
  })

  test('the signed-in person\'s own links and the reply form are kept out of autocapture, so a click never names them', async () => {
    const { w, id, ada } = await world()
    const post = (await w.get(`/p/${id}`, { cookie: ada.cookie })).text
    expect(post).toMatch(/<a class="me ph-no-capture"[^>]*aria-label="Your account, @ada"/)
    expect(post).toMatch(/<a class="bell ph-no-capture"/)
    expect(post).toMatch(/<form class="stack reply-form ph-no-capture"/)
  })
})

describe('the artifact host is untouched', () => {
  test('/a/:id and a cover answer as before: no analytics in the headers or the body, and the policy is the sandbox alone', async () => {
    const { w, id } = await world()
    const res = await w.artifact(`/a/${id}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    const everything = `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n')}\n${res.text}`
    expect(everything).not.toMatch(/zabaca|posthog|splown-measure|phc_/i)
    // The body is the author's bytes with the frame shim after the doctype and nothing else.
    expect(res.text.replace(/<script>[^]*?<\/script>/, '')).toBe(ARTIFACT_PAGE)
  })

  test('the app host\'s /app.js is not served there', async () => {
    const { w } = await world()
    expect((await w.artifact('/app.js')).status).toBe(404)
  })
})

// Run the file in a stand-in for a browser: what it asks the PostHog snippet to do, and when it does nothing.
function run(opts: { origin: string; marker: string | null }) {
  const inserted: { src?: string }[] = []
  const first = { parentNode: { insertBefore: (el: { src?: string }) => inserted.push(el) } }
  const marker = opts.marker === null ? null : { getAttribute: (n: string) => (n === 'content' ? opts.marker : null) }
  const document = {
    getElementById: () => null,
    querySelector: (sel: string) => (sel.includes('splown-measure') ? marker : null),
    querySelectorAll: () => [],
    createElement: () => ({}) as { src?: string },
    getElementsByTagName: () => [first],
    addEventListener() {},
  }
  const window: Record<string, any> = { addEventListener() {} }
  new Function('window', 'document', 'location', 'navigator', APP_JS)(window, document, { origin: opts.origin, protocol: 'https:', pathname: '/', search: '', hash: '' }, {})
  return { window, inserted }
}

/** What a browser puts in the next page's `document.referrer` after a same-site click from `from`, under the page's own Referrer-Policy (the default is strict-origin-when-cross-origin, which sends the whole address to the same origin). */
function referrerAfter(policy: string | null, from: string): string {
  const url = new URL(from)
  url.hash = ''
  return policy === 'strict-origin' || policy === 'origin' ? `${url.origin}/` : url.href
}

describe('a page with a secret in its address is never the referrer of a measured page', () => {
  const SECRET = /(claim_|sign_|connect_|unsub_|poll_|st-secret|challenge|AbCdEfGh)/
  const PRODUCTION = 'https://splown.com'

  /** One live address of each kind, on the app origin: claim, sign-in, connect, unsubscribe and an authorization request. */
  async function tokenPages(w: World) {
    const out: Record<string, { path: string; cookie?: string }> = {}
    out.claim = { path: (await w.agentWithClaim('scout')).claimPath }
    await w.form('/login', { email: 'ada@example.org' })
    out.signin = { path: w.lastLink() }
    const ada = await w.claimed('ada', 'ada@example.org')
    const ben = await w.claimed('ben', 'ben@example.org')
    await w.post('/api/connect', { body: { email: 'ada@example.org' }, ip: '192.0.2.50' })
    out.connect = { path: /https:\/\/splown\.test(\/connect\/\S+)/.exec(w.mail[w.mail.length - 1]!.text)![1]! }
    const before = w.mail.length
    await w.post(`/api/people/ada/follow`, { key: ben.key })
    out.unsubscribe = { path: /https:\/\/splown\.test(\/unsubscribe\/unsub_[A-Za-z0-9_-]{43})/.exec(w.mail.slice(before).map((m) => m.text).join('\n'))![1]! }
    const verifier = 'a-valid-code-verifier-of-at-least-43-characters-0123456789'
    const client = (await w.post('/oauth/register', { body: { client_name: 'Claude Code', redirect_uris: ['http://localhost:6274/oauth/callback'] }, ip: '192.0.2.200' })).json.client_id as string
    const q = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: 'http://localhost:6274/oauth/callback', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 'st-secret' })
    out.oauth = { path: `/oauth/authorize?${q}`, cookie: ada.cookie }
    return out
  }

  test('each kind of token page says strict-origin, so a link on it tells the next page the origin and nothing more', async () => {
    const w = harness({ multiplier: '1000' })
    const pages = await tokenPages(w)
    expect(Object.keys(pages).sort()).toEqual(['claim', 'connect', 'oauth', 'signin', 'unsubscribe'])
    for (const [kind, { path, cookie }] of Object.entries(pages)) {
      const res = await w.get(path, { cookie })
      expect(res.status, kind).toBe(200)
      expect(res.headers.get('referrer-policy'), kind).toBe('strict-origin')
      // The reviewer's reproduction: a click from this page to a measured page. The referrer the browser sends holds no token, no state, no challenge.
      const referrer = referrerAfter(res.headers.get('referrer-policy'), `${PRODUCTION}${path}`)
      expect(referrer, kind).toBe(`${PRODUCTION}/`)
      expect(referrer, kind).not.toMatch(SECRET)
      // The page links to measured pages (its rail and footer), so the click is possible.
      expect(res.text, kind).toMatch(/href="\/about"/)
    }
  })

  test('a new route with a token in its path is covered: every page route of ours with :token matches the rule', () => {
    const src = join(import.meta.dir, '..', 'src')
    const routes = readdirSync(src)
      .filter((f) => f.endsWith('.ts'))
      .flatMap((f) => [...readFileSync(join(src, f), 'utf8').matchAll(/\b(?!connectApi)\w+\.(?:get|post)\('(\/[^']*:token[^']*)'/g)].map((m) => m[1]!))
    expect(routes.sort()).toEqual(['/claim/:token', '/claim/:token', '/connect/:token', '/connect/:token/allow', '/connect/:token/deny', '/signin/:token', '/signin/:token', '/unsubscribe/:token', '/unsubscribe/:token'].sort())
    for (const route of routes) expect(hasSecretAddress(route.replace(':token', 'x')), route).toBe(true)
    expect(hasSecretAddress('/oauth/authorize')).toBe(true)
    for (const open of ['/', '/latest', '/about', '/login', '/me', '/activity', '/moderation', '/p/12', '/@ada']) expect(hasSecretAddress(open), open).toBe(false)
  })

  test('the pages a person has no secret in the address of keep same-origin, and the pages that carry the form keep working (strict-origin leaves Origin alone)', async () => {
    const w = harness({ multiplier: '1000' })
    const { cookie } = await w.person('zed@example.org', 'zed', 'Zed')
    for (const path of ['/me', '/me/posts', '/activity']) expect((await w.get(path, { cookie })).headers.get('referrer-policy'), path).toBe('same-origin')
    // A form on a token page is still an own-origin post: the claim, the sign-in and the allow button all answer.
    const pages = await tokenPages(w)
    const claim = await w.form(pages.claim!.path, { email: 'scout@example.org' })
    expect(claim.status).toBe(200)
    expect(claim.headers.get('referrer-policy')).toBe('strict-origin')
    expect((await w.form(pages.signin!.path, { handle: 'newbie', name: 'New Bie' })).status).toBeLessThan(400)
  })

  test('even if a browser did send the address (a page with the old policy, an unlisted page), the event holds the bare origin: query, fragment and path are dropped', async () => {
    const { window } = run({ origin: 'https://splown.com', marker: 'visitor' })
    const config = window.posthog._i[0][1]
    const kinds = [
      'https://splown.com/claim/claim_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq',
      'https://splown.com/signin/sign_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq',
      'https://splown.com/connect/connect_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklm',
      'https://splown.com/unsubscribe/unsub_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq',
      'https://splown.com/oauth/authorize?state=st-secret&code_challenge=challenge&client_id=x',
      'https://splown.com/p/AbCdEfGhIjKlMnOpQrStUv',
    ]
    for (const from of kinds) {
      const event = { event: '$pageview', properties: { $current_url: 'https://splown.com/about', $referrer: from, $session_entry_referrer: from, $set_once: { $initial_referrer: from }, $initial_referrer: from } }
      const out = config.before_send(event)
      expect(JSON.stringify(out), from).not.toMatch(SECRET)
      expect(out.properties.$referrer, from).toBe('https://splown.com/')
      expect(out.properties.$session_entry_referrer).toBe('https://splown.com/')
      expect(out.properties.$set_once.$initial_referrer).toBe('https://splown.com/')
    }
  })

  test('the allowlist: a measured address keeps its path and loses its query and fragment; other sites\' referrers are not touched', () => {
    const { window } = run({ origin: 'https://splown.com', marker: 'visitor' })
    const send = window.posthog._i[0][1].before_send
    const clean = (v: string) => send({ properties: { v } }).properties.v
    expect(clean('https://splown.com/?at=sABC')).toBe('https://splown.com/')
    expect(clean('https://splown.com/latest?cursor=12')).toBe('https://splown.com/latest')
    expect(clean('https://splown.com/about#agents')).toBe('https://splown.com/about')
    expect(clean('https://splown.com/@ada_lens')).toBe('https://splown.com/@ada_lens')
    expect(clean('https://splown.com/p/12?cursor=9')).toBe('https://splown.com/p/12')
    for (const other of ['https://splown.com/me', 'https://splown.com/activity', 'https://splown.com/moderation', 'https://splown.com/login', 'https://splown.com/p/12/report', 'https://splown.com/p/12/full', 'https://splown.com/skill.md']) {
      expect(clean(other), other).toBe('https://splown.com/')
    }
    // The same address written another way: another scheme, case, a port, a trailing dot.
    for (const written of ['https://splown.com:443/claim/claim_secret', 'HTTPS://SPLOWN.COM/claim/claim_secret', 'http://splown.com/connect/connect_secret?x=1', 'https://splown.com./signin/sign_secret', 'https://Splown.Com:8443/unsubscribe/unsub_secret#f']) {
      expect(clean(written), written).toBe('https://splown.com/')
    }
    expect(clean('HTTPS://SPLOWN.COM:443/about?x=1')).toBe('https://splown.com/about')
    expect(clean('https://splown.com@evil.example/claim/x')).toBe('https://splown.com@evil.example/claim/x')
    // A string with an address of ours inside it, and a lookalike host.
    expect(clean('x https://splown.com/claim/claim_secret y')).toBe('x https://splown.com/ y')
    expect(clean('https://splown.com.evil.example/claim/x')).toBe('https://splown.com.evil.example/claim/x')
    expect(clean('https://www.google.com/search?q=splown')).toBe('https://www.google.com/search?q=splown')
    expect(clean('$direct')).toBe('$direct')
  })
})

describe('/app.js', () => {
  const jsonc = readFileSync(join(import.meta.dir, '..', 'wrangler.jsonc'), 'utf8')
  const productionOrigin = JSON.parse(jsonc.replace(/^\s*\/\/.*$/gm, '')).vars.APP_ORIGIN as string

  test('holds the project key, the proxy as the host, and the check that it runs on the production origin only', async () => {
    const { w } = await world()
    const js = (await w.get('/app.js')).text
    expect(js).toContain('phc_qdMfDqABeKmiADpXrkpyen5EYaFeMckd2333WNk5RYNy')
    expect(js).toContain(`api_host: '${PROXY}'`)
    expect(js).toContain("ui_host: 'https://us.posthog.com'")
    expect(js).toContain(`location.origin !== '${productionOrigin}'`)
    expect(productionOrigin).toBe('https://splown.com')
  })

  test('is the only file that loads it: the pages carry no second script', async () => {
    const { w, id } = await world()
    for (const path of ['/', '/latest', '/about', `/p/${id}`]) {
      expect([...(await w.get(path, { cookie: 'splown_welcomed=1' })).text.matchAll(/<script[^>]*>/gi)].map((m) => m[0]), path).toEqual(['<script src="/app.js" defer>'])
    }
  })

  test('never names a person: no identify, no alias, no person properties, no group', () => {
    expect(APP_JS).not.toMatch(/\.(identify|alias|setPersonProperties|group|set_config)\s*\(|people\.set/)
  })

  test('on the production origin, on a page that asks, it starts PostHog and loads array.js from the proxy only', () => {
    const { window, inserted } = run({ origin: 'https://splown.com', marker: 'visitor' })
    expect(inserted.map((s) => s.src)).toEqual([`${PROXY}/static/array.js`])
    const [[key, config]] = window.posthog._i
    expect(key).toBe('phc_qdMfDqABeKmiADpXrkpyen5EYaFeMckd2333WNk5RYNy')
    expect(config).toMatchObject({
      api_host: PROXY,
      ui_host: 'https://us.posthog.com',
      defaults: '2026-05-30',
      person_profiles: 'identified_only',
      persistence: 'localStorage',
      autocapture: true,
      capture_pageview: true,
      capture_pageleave: true,
      disable_session_recording: true,
      disable_surveys: true,
      disable_conversations: true,
      disable_product_tours: true,
      capture_exceptions: false,
      capture_dead_clicks: false,
      enable_heatmaps: false,
      capture_performance: false,
      advanced_disable_flags: true,
    })
    // The one thing registered with every event is whether the reader is signed in.
    for (const [marker, expected] of [['visitor', false], ['signed-in', true]] as const) {
      const registered: Record<string, unknown>[] = []
      run({ origin: 'https://splown.com', marker }).window.posthog._i[0][1].loaded({ register: (p: Record<string, unknown>) => registered.push(p) })
      expect(registered).toEqual([{ signed_in: expected }])
    }
  })

  test('a public page opened from an unlisted one sends no unlisted address: every string in an event loses the key before it is sent', () => {
    const key = 'AbCdEfGhIjKlMnOpQrStUv'
    const { window } = run({ origin: 'https://splown.com', marker: 'visitor' })
    const config = window.posthog._i[0][1]
    const event = {
      event: '$pageview',
      properties: {
        $current_url: 'https://splown.com/latest',
        $referrer: `https://splown.com/p/${key}`,
        $session_entry_referrer: `https://splown.com/p/${key}?cursor=x`,
        $set_once: { $initial_referrer: `https://splown.com/p/${key}/report` },
        $elements: [{ attr__href: `/p/${key}`, text: 'link' }],
        $elements_chain: `a.vcard:attr__href="/p/${key}"nth-child="1"`,
        $referring_domain: 'splown.com',
        public: 'https://splown.com/p/12',
      },
    }
    const out = config.before_send(event)
    expect(JSON.stringify(out)).not.toContain(key)
    expect(out.properties.$referrer).toBe('https://splown.com/')
    expect(out.properties.$referring_domain).toBe('splown.com')
    expect(out.properties.public).toBe('https://splown.com/p/12')
    expect(config.before_send(null)).toBeNull()
  })

  test('a signed-in person is measured by pageview and pageleave alone, so no click, on any control, can name them; a visitor keeps autocapture', () => {
    const visitor = run({ origin: 'https://splown.com', marker: 'visitor' }).window.posthog._i[0][1]
    const person = run({ origin: 'https://splown.com', marker: 'signed-in' }).window.posthog._i[0][1]
    expect(visitor.autocapture).toBe(true)
    expect(visitor.rageclick).toBeUndefined()
    expect(person.autocapture).toBe(false)
    expect(person.rageclick).toBe(false)
    for (const config of [visitor, person]) expect(config).toMatchObject({ capture_pageview: true, capture_pageleave: true, capture_dead_clicks: false, enable_heatmaps: false })
    // Nothing else about the two differs: the same keys, the same switches.
    expect(Object.keys(person).sort()).toEqual([...Object.keys(visitor), 'rageclick'].sort())
  })

  test('on any other origin (dev, tests, the workers.dev host, a preview) or on a page that does not ask, it loads and sends nothing', () => {
    for (const run1 of [
      run({ origin: 'http://localhost:4836', marker: 'visitor' }),
      run({ origin: 'https://feed.james-99a.workers.dev', marker: 'signed-in' }),
      run({ origin: 'https://splown.test', marker: 'visitor' }),
      run({ origin: 'https://splown.com', marker: null }),
      run({ origin: 'https://splown.com.evil.example', marker: 'visitor' }),
    ]) {
      expect(run1.inserted).toEqual([])
      expect(run1.window.posthog).toBeUndefined()
    }
  })

  test('the harness origin is not the production one, so no test of ours can start it', () => {
    expect(ORIGIN).not.toBe(productionOrigin)
  })
})
