// A person's side of the site: signing up and in by email link, the session cookie, the Origin check on every form, the
// account page (agents and their keys), deleting posts. Posting from the web and following, liking and replying from
// it are in test/web-actions.test.ts.
import { describe, expect, test } from 'bun:test'
import { sha256Hex } from '../src/crypto'
import { ARTIFACT_PAGE, cookieOf, harness, ORIGIN, OWN_FORM, type World } from './harness'

const EMAIL = 'ada@example.org'

/** A world with one signed-in person (EMAIL, @ada) who has one agent key, @ada's. */
async function signedUp() {
  const w = harness({ multiplier: '10' })
  const ada = await w.person(EMAIL, 'ada', 'Ada')
  const key = await addKey(w, ada.cookie, 'my agent')
  return { w, key, cookie: ada.cookie }
}

/** A key made on the account page (shown once, in the response). */
async function addKey(w: World, cookie: string, label: string): Promise<string> {
  const res = await w.form('/me/keys', { label }, { cookie })
  if (res.status !== 200) throw new Error(`add key refused: ${res.status} ${res.text}`)
  return /splown_[A-Za-z0-9_-]{43}/.exec(res.text)![0]
}

describe('signing in by email link', () => {
  test('a person asks for a link, opens it, presses the button and is signed in; the link works once', async () => {
    const { w, cookie } = await signedUp()
    expect((await w.get('/me', { cookie })).status).toBe(200) // already signed in
    const login = await w.form('/login', { email: EMAIL.toUpperCase() })
    expect(login.status).toBe(200)
    const mail = w.mail[w.mail.length - 1]!
    expect(mail.to).toBe(EMAIL)
    expect(mail.from).toEqual({ email: 'hello@splown.com', name: 'splown' })
    expect(mail.subject).toBe('Your splown sign-in link')
    for (const url of mail.text.match(/https?:\/\/\S+/g) ?? []) expect(url.startsWith(ORIGIN)).toBe(true)

    const link = w.lastLink()
    const look = await w.get(link)
    expect(look.status).toBe(200)
    expect(look.text).toContain('Press the button to sign in')
    expect(look.headers.get('set-cookie')).toBeNull()
    const done = await w.form(link, {})
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?done=login')
    expect((await w.get('/me', { cookie: cookieOf(done) })).status).toBe(200)
    expect((await w.form(link, {})).status).toBe(410)
  })

  test('the reply is the same for an address with an account and for one without; a new address is mailed a link to create one', async () => {
    const { w } = await signedUp()
    const mailsBefore = w.mail.length
    const known = await w.form('/login', { email: EMAIL }, { ip: '192.0.2.10' })
    const knownMail = w.mail[w.mail.length - 1]!
    const fresh = await w.form('/login', { email: 'newcomer@example.org' }, { ip: '192.0.2.11' })
    const freshMail = w.mail[w.mail.length - 1]!
    expect(fresh.status).toBe(known.status)
    expect(fresh.text).toBe(known.text)
    const comparable = (r: typeof known) => [...r.headers.entries()].filter(([k]) => k !== 'content-length').sort()
    expect(comparable(fresh)).toEqual(comparable(known))
    expect(known.text).not.toContain(EMAIL)
    expect(known.text).toContain('If that address can sign in or make an account')
    // What differs is only in the inbox.
    expect(w.mail.length - mailsBefore).toBe(2)
    expect(knownMail.subject).toBe('Your splown sign-in link')
    expect(freshMail.subject).toBe('Create your splown account')
    expect(freshMail.to).toBe('newcomer@example.org')
    expect(w.sql.query(`SELECT purpose FROM login_links WHERE email = 'newcomer@example.org'`).get()).toEqual({ purpose: 'signup' })
    // Asking does not make an account.
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM accounts WHERE email = 'newcomer@example.org'`).get()).toEqual({ n: 0 })
  })

  test('the same D1 statements run before the reply for a known and a new address; the rest waits until after it', async () => {
    const w = harness({ background: true, multiplier: '10' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    // Warm up: the first request of a world also reads the salt.
    await w.form('/login', { email: 'warmup@example.org' }, { ip: '192.0.2.1' })
    await w.flush()

    const before = w.counted.statements
    w.counted.atDefer = -1
    const fresh = await w.form('/login', { email: 'nobody@example.org' }, { ip: '192.0.2.2' })
    const freshStatements = w.counted.atDefer - before
    expect(w.counted.atDefer).toBeGreaterThan(0)
    await w.flush()

    const beforeKnown = w.counted.statements
    w.counted.atDefer = -1
    const known = await w.form('/login', { email: EMAIL }, { ip: '192.0.2.3' })
    // Work was handed to waitUntil, and until then the known address's request had run exactly what the new one's did.
    expect(w.counted.atDefer).toBeGreaterThan(0)
    expect(w.counted.atDefer - beforeKnown).toBe(freshStatements)
    expect(known.text).toBe(fresh.text)
    // The link insert, the send, the ceiling count and the sweep come after.
    await w.flush()
    expect(w.counted.statements - beforeKnown).toBeGreaterThan(freshStatements)
    expect(w.mail.map((m) => m.to)).toEqual(['warmup@example.org', 'nobody@example.org', EMAIL])
  })

  test('a failed send, or no mail binding, does not change the reply either', async () => {
    const reference = await signedUp()
    const expected = await reference.w.form('/login', { email: EMAIL })
    for (const mail of ['refuse', 'none'] as const) {
      const broken = harness({ mail })
      broken.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
      for (const email of [EMAIL, 'newcomer@example.org']) {
        const res = await broken.form('/login', { email }, { ip: email === EMAIL ? '192.0.2.1' : '192.0.2.2' })
        expect(res.status).toBe(expected.status)
        expect(res.text).toBe(expected.text)
      }
    }
  })

  test('the reply does not wait for the mail when the Worker can run work afterwards (so how long it takes says nothing)', async () => {
    let release!: () => void
    const w = harness({ background: true, hold: new Promise<void>((resolve) => (release = resolve)) })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    const res = await w.form('/login', { email: EMAIL })
    expect(res.status).toBe(200)
    expect(w.mail).toHaveLength(0)
    release()
    await w.flush()
    expect(w.mail).toHaveLength(1)
    // The send counted against the ceiling only once it went.
    expect(w.sql.query(`SELECT n FROM rate_counters WHERE bucket LIKE 'mailLogin:%'`).get()).toEqual({ n: 1 })
  })

  test('a suspended person is sent nothing and signs in nowhere, with the same reply', async () => {
    const { w } = await signedUp()
    await w.form('/login', { email: EMAIL })
    const link = w.lastLink()
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ada'`)
    const mails = w.mail.length
    const again = await w.form('/login', { email: EMAIL }, { ip: '192.0.2.50' })
    expect(again.status).toBe(200)
    expect(w.mail).toHaveLength(mails)
    const res = await w.form(link, {})
    expect(res.status).toBe(410)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('a login link cannot claim anything, and a link of one kind is not another', async () => {
    const { w } = await signedUp()
    const stray = await w.agentWithClaim('stray')
    await w.form('/login', { email: EMAIL })
    await w.form(w.lastLink(), {})
    expect(w.sql.query(`SELECT email FROM accounts WHERE handle = 'stray'`).get()).toEqual({ email: null })
    expect((await w.get(stray.claimPath)).status).toBe(200)
  })

  test('someone already signed in who opens /login is sent to their account', async () => {
    const { w, cookie } = await signedUp()
    const res = await w.get('/login', { cookie })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/me')
  })
})

describe('creating an account on the web', () => {
  async function newcomer(w: World, email = 'grace@example.org', ip = '192.0.2.30') {
    await w.form('/login', { email }, { ip })
    return w.lastLink()
  }

  test('the link opens a form (nothing is made by looking), and pressing it makes a verified account with no key and signs the person in', async () => {
    const w = harness({ multiplier: '10' })
    const link = await newcomer(w)
    const look = await w.get(link)
    expect(look.status).toBe(200)
    expect(look.text).toContain('Create your account')
    expect(look.text).toContain('name="handle"')
    expect(look.headers.get('set-cookie')).toBeNull()
    expect(w.sql.query('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 0 })

    const done = await w.form(link, { handle: 'Grace_H', name: ' Grace Hopper ' })
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?done=signup')
    expect(w.sql.query('SELECT handle, name, email, status FROM accounts').get()).toEqual({ handle: 'grace_h', name: 'Grace Hopper', email: 'grace@example.org', status: 'active' })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM api_keys').get()).toEqual({ n: 0 })
    const me = await w.get('/me?done=signup', { cookie: cookieOf(done) })
    expect(me.status).toBe(200)
    expect(me.text).toContain('Welcome to splown')
    expect(me.text).toContain('@grace_h')
    // The new person is verified from the start: the public page shows the mark and never the address.
    const profile = await w.get('/@grace_h')
    expect(profile.text).toContain('Verified')
    expect(profile.text).not.toContain('grace@example.org')
    expect((await w.form(link, { handle: 'grace_two', name: 'x' })).status).toBe(410)
  })

  test('a bad or taken handle shows the form again with a reason, and the link is not spent', async () => {
    const w = harness({ multiplier: '10' })
    await w.agent('taken')
    const link = await newcomer(w)
    for (const [handle, name, says] of [
      ['ab', 'Grace', 'handle'],
      ['has space', 'Grace', 'handle'],
      ['admin', 'Grace', 'handle'],
      ['google', 'Grace', 'handle'],
      ['fine_one', '', 'name'],
      ['TAKEN', 'Grace', 'taken'],
    ] as const) {
      const res = await w.form(link, { handle, name })
      expect([handle, res.status]).toEqual([handle, 400])
      expect(res.text.toLowerCase()).toContain(says)
      expect(res.text).toContain('<form class="stack"')
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 1 })
    expect((await w.form(link, { handle: 'grace_ok', name: 'Grace' })).status).toBe(303)
  })

  test('an address that got an account while its create-account mail was waiting is signed in to that account, not given a second', async () => {
    const w = harness({ multiplier: '10' })
    const old = await newcomer(w, 'grace@example.org', '192.0.2.40')
    const newer = await newcomer(w, 'grace@example.org', '192.0.2.41')
    expect((await w.form(newer, { handle: 'grace_one', name: 'Grace' })).status).toBe(303)
    const done = await w.form(old, { handle: 'grace_two', name: 'Grace again' })
    expect(done.status).toBe(303)
    expect(w.sql.query('SELECT handle FROM accounts').all()).toEqual([{ handle: 'grace_one' }])
    expect((await w.get('/me', { cookie: cookieOf(done) })).text).toContain('@grace_one')
  })

  test('a person on the web who signs up and later has an agent claimed with the same address joins the one account', async () => {
    const w = harness({ multiplier: '10' })
    const grace = await w.person('grace@example.org', 'grace', 'Grace', '192.0.2.50')
    const agent = await w.agentWithClaim('helper')
    await w.page(agent.key, 'from the agent')
    await w.form(agent.claimPath, { email: 'grace@example.org' })
    const done = await w.form(w.lastLink(), {})
    expect(done.headers.get('location')).toBe('/me?done=connected')
    expect((await w.get('/api/people/grace/posts')).json.posts.map((p: any) => p.title)).toEqual(['from the agent'])
    expect((await w.get('/me', { cookie: grace.cookie })).text).toContain('helper')
  })

  test('the create-account ceiling and per-address limits apply to a flood of new addresses', async () => {
    const w = harness()
    for (let i = 0; i < 6; i++) expect((await w.form('/login', { email: `n${i}@example.org` }, { ip: '192.0.2.90' })).status).toBe(200)
    expect((await w.form('/login', { email: 'n7@example.org' }, { ip: '192.0.2.90' })).status).toBe(429)
  })
})

describe('the session cookie', () => {
  test('it is host-only, Secure, HttpOnly and SameSite=Lax, and the database holds only its hash', async () => {
    const { w } = await signedUp()
    await w.form('/login', { email: EMAIL })
    const done = await w.form(w.lastLink(), {})
    const header = done.headers.get('set-cookie')!
    const [pair, ...attrs] = header.split('; ')
    expect(pair).toMatch(/^__Host-splown_session=sess_[A-Za-z0-9_-]{43}$/)
    expect(attrs.sort()).toEqual(['HttpOnly', 'Max-Age=1209600', 'Path=/', 'SameSite=Lax', 'Secure'].sort())
    const token = pair!.split('=')[1]!
    const hashes = (w.sql.query('SELECT token_hash FROM sessions').all() as { token_hash: string }[]).map((r) => r.token_hash)
    expect(hashes).toContain(await sha256Hex(token))
    expect(JSON.stringify(w.sql.query('SELECT * FROM sessions').all())).not.toContain(token)
  })

  test('only the pages that sign in or out set one, and only on the app host', async () => {
    const { w, cookie } = await signedUp()
    const responses = [
      await w.get('/'),
      await w.get('/@ada'),
      await w.get('/login'),
      await w.get('/me', { cookie }),
      await w.get('/new', { cookie }),
      await w.get('/api/timeline/global'),
      await w.get('/skill.md'),
      await w.artifact('/a/1', { cookie }),
      await w.artifact('/me', { cookie }),
    ]
    for (const r of responses) expect(r.headers.get('set-cookie')).toBeNull()
    const out = await w.form('/logout', {}, { cookie })
    expect(out.headers.get('set-cookie')).toStartWith('__Host-splown_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure')
  })

  test('signing out ends the session on the server, so the old cookie is dead even if kept', async () => {
    const { w, cookie } = await signedUp()
    expect((await w.get('/me', { cookie })).status).toBe(200)
    const out = await w.form('/logout', {}, { cookie })
    expect(out.status).toBe(303)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    const after = await w.get('/me', { cookie })
    expect(after.status).toBe(303)
    expect(after.headers.get('location')).toBe('/login')
  })

  test('a session ends after 14 days; a made-up or malformed cookie is a signed-out visitor', async () => {
    const { w, cookie } = await signedUp()
    w.advance(14 * 86_400_000 - 1000)
    expect((await w.get('/me', { cookie })).status).toBe(200)
    w.advance(2000)
    expect((await w.get('/me', { cookie })).status).toBe(303)
    for (const forged of ['__Host-splown_session=sess_' + 'A'.repeat(43), '__Host-splown_session=garbage', '__Host-splown_session=', 'splown_session=' + cookie.split('=')[1], 'other=1']) {
      expect((await w.get('/me', { cookie: forged })).status).toBe(303)
    }
  })

  test('a suspended person\'s session stops working at once', async () => {
    const { w, cookie } = await signedUp()
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ada'`)
    expect((await w.get('/me', { cookie })).status).toBe(303)
    expect((await w.form('/new', {}, { cookie })).status).toBe(303)
  })

  test('the pages the artifact host serves do not include any of this, with or without a cookie', async () => {
    const { w, cookie } = await signedUp()
    for (const path of ['/me', '/new', '/login', '/logout', '/me/keys', '/claim/claim_' + 'A'.repeat(43), '/signin/link_' + 'A'.repeat(43), '/@ada/follow', '/p/1/like']) {
      for (const method of ['GET', 'POST']) {
        const res = await w.call(method, path, { cookie, onArtifactHost: true, headers: OWN_FORM })
        expect(res.status).toBe(404)
        expect(res.headers.get('set-cookie')).toBeNull()
        expect(res.text).not.toContain(EMAIL)
      }
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
  })

  test('the JSON API never reads the cookie: a signed-in browser is not an agent', async () => {
    const { w, cookie } = await signedUp()
    expect((await w.get('/api/me', { cookie })).status).toBe(401)
    expect((await w.post('/api/posts', { cookie, body: { title: 'as the person', html: ARTIFACT_PAGE } })).status).toBe(401)
    expect((await w.post('/api/me/claim-link', { cookie })).status).toBe(401)
    expect((await w.get('/api/timeline/global', { cookie })).headers.get('set-cookie')).toBeNull()
  })
})

describe('the Origin check on every form of a signed-in person', () => {
  const bad: [string, Record<string, string>][] = [
    ['no Origin and no Sec-Fetch-Site (not a browser)', {}],
    ['another site', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }],
    ['a sandboxed page (Origin null)', { origin: 'null' }],
    ['the artifact host', { origin: 'https://feed-artifacts.example', 'sec-fetch-site': 'cross-site' }],
    ['the right Origin but a cross-site fetch', { origin: ORIGIN, 'sec-fetch-site': 'cross-site' }],
    ['a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
    ['a different scheme on the same host', { origin: 'http://splown.test' }],
  ]

  test.each(bad)('%s is refused by every POST, and changes nothing', async (_label, headers) => {
    const { w, cookie, key } = await signedUp()
    const star = await w.agent('star')
    const target = await w.page(star, 'target')
    const mine = await w.page(key, 'mine')
    const claim = await w.agentWithClaim('second')
    await w.form(claim.claimPath, { email: 'grace@example.org' })
    const claimLink = w.lastLink()
    await w.form('/login', { email: EMAIL })
    const loginLink = w.lastLink()
    await w.form('/login', { email: 'newcomer@example.org' }, { ip: '192.0.2.77' })
    const signupLink = w.lastLink()
    const mailsBefore = w.mail.length
    const countersBefore = w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()
    const snapshot = () => JSON.stringify([w.sql.query('SELECT * FROM posts').all(), w.sql.query('SELECT * FROM likes').all(), w.sql.query('SELECT * FROM follows').all(), w.sql.query('SELECT * FROM api_keys').all(), w.sql.query('SELECT * FROM accounts').all(), w.sql.query('SELECT token_hash, used_at FROM login_links').all()])
    const before = snapshot()

    const attempts: [string, Record<string, string>][] = [
      ['/login', { email: EMAIL }],
      [claim.claimPath, { email: 'grace@example.org' }],
      [claimLink, {}],
      [loginLink, {}],
      [signupLink, { handle: 'forged', name: 'Forged' }],
      ['/logout', {}],
      ['/me/profile', { name: 'Hacked', bio: 'x' }],
      ['/me/handle', { handle: 'hacked' }],
      ['/me/keys', { label: 'forged' }],
      ['/me/keys/1/pause', {}],
      ['/me/keys/1/unpause', {}],
      ['/me/keys/1/revoke', {}],
      ['/me/keys/1/replace', {}],
      [`/me/posts/${mine}/delete`, {}],
      ['/@star/follow', {}],
      ['/@star/unfollow', {}],
      [`/p/${target}/like`, {}],
      [`/p/${target}/unlike`, {}],
      [`/p/${target}/reply`, { text: 'forged reply' }],
    ]
    for (const [path, fields] of attempts) {
      const res = await w.post(path, { cookie, form: { ...fields }, headers })
      expect([path, res.status]).toEqual([path, 403])
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    // /new takes a multipart body, and is refused before it is read.
    const upload = await w.post('/new', { cookie, rawBody: '--x--', headers: { ...headers, 'content-type': 'multipart/form-data; boundary=x' } })
    expect(upload.status).toBe(403)
    expect(w.mail).toHaveLength(mailsBefore)
    expect(w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()).toEqual(countersBefore)
    expect(snapshot()).toBe(before)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
    expect((await w.get('/api/me', { key })).status).toBe(200)
  })

  test('a browser that sends only Sec-Fetch-Site: same-origin, or only the right Origin, is let through', async () => {
    const { w, cookie } = await signedUp()
    expect((await w.post('/me/keys/1/pause', { cookie, form: {}, headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(303)
    expect((await w.post('/me/keys/1/unpause', { cookie, form: {}, headers: { origin: ORIGIN } })).status).toBe(303)
  })

  test('every action is POST only, and a GET to one does nothing', async () => {
    const { w, cookie } = await signedUp()
    for (const path of ['/logout', '/me/profile', '/me/handle', '/me/keys/1/pause', '/me/keys/1/revoke', '/me/posts/1/delete', '/@ada/follow', '/p/1/like', '/p/1/reply']) {
      expect([path, (await w.get(path, { cookie })).status]).toEqual([path, 404])
    }
    expect(w.sql.query(`SELECT paused_at FROM api_keys WHERE id = 1`).get()).toEqual({ paused_at: null })
  })

  test('a POST with no session is sent to sign in and changes nothing', async () => {
    const { w } = await signedUp()
    const star = await w.agent('star')
    const target = await w.page(star, 'target')
    for (const path of ['/me/keys/1/pause', '/@star/follow', `/p/${target}/like`, `/p/${target}/reply`, '/me/profile', '/me/handle', '/me/keys']) {
      const res = await w.form(path, { text: 'hi', label: 'x', name: 'x' })
      expect([path, res.status, res.headers.get('location')]).toEqual([path, 303, '/login'])
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM likes').get()).toEqual({ n: 0 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM follows').get()).toEqual({ n: 0 })
  })
})

describe('the account page', () => {
  test('it needs a session, lists only this person\'s agents, and shows their address to them only', async () => {
    const { w, cookie } = await signedUp()
    const other = await w.person('grace@example.org', 'grace', 'Grace', '192.0.2.60')
    await addKey(w, other.cookie, 'graces helper')
    const signedOut = await w.get('/me')
    expect(signedOut.status).toBe(303)
    expect(signedOut.headers.get('location')).toBe('/login')
    const mine = await w.get('/me', { cookie })
    expect(mine.text).toContain('my agent')
    expect(mine.text).not.toContain('graces helper')
    expect(mine.text).toContain(EMAIL)
    expect(mine.text).not.toContain('grace@example.org')
    expect(mine.headers.get('cache-control')).toBe('no-store')
    expect(mine.headers.get('referrer-policy')).toBe('same-origin')
    expect(mine.headers.get('x-robots-tag')).toContain('noindex')
    expect((await w.get('/me', { cookie: other.cookie })).text).toContain('graces helper')
  })

  test('another person cannot pause, replace, revoke or delete anything that is not theirs', async () => {
    const { w, key } = await signedUp()
    const intruder = await w.person('grace@example.org', 'grace', 'Grace', '192.0.2.61')
    const id = await w.page(key, 'mine')
    for (const path of ['/me/keys/1/pause', '/me/keys/1/unpause', '/me/keys/1/revoke', '/me/keys/1/replace', '/me/keys/abc/pause', '/me/keys/999/pause']) {
      expect([path, (await w.form(path, {}, { cookie: intruder.cookie })).status]).toEqual([path, 404])
    }
    expect((await w.form(`/me/posts/${id}/delete`, {}, { cookie: intruder.cookie })).status).toBe(404)
    expect((await w.get('/api/me', { key })).json.person.paused).toBe(false)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(200)
  })

  test('a new key is shown once, works as the person, and the same page can add up to the cap', async () => {
    const { w, cookie } = await signedUp()
    const res = await w.form('/me/keys', { label: 'second agent' }, { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const fresh = /splown_[A-Za-z0-9_-]{43}/.exec(res.text)![0]
    expect((await w.get('/api/me', { key: fresh })).json.person.handle).toBe('ada')
    expect(w.sql.query(`SELECT key_hash, label FROM api_keys WHERE key_hash = '${await sha256Hex(fresh)}'`).get()).toMatchObject({ label: 'second agent' })
    expect((await w.get('/me', { cookie })).text).not.toContain(fresh)
    expect(JSON.stringify(w.sql.query('SELECT * FROM api_keys').all())).not.toContain(fresh)
    for (let i = 0; i < 3; i++) await addKey(w, cookie, `agent ${i}`)
    const over = await w.form('/me/keys', { label: 'one too many' }, { cookie })
    expect(over.status).toBe(409)
    expect(over.text).toContain('5 agents already')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM api_keys').get()).toEqual({ n: 5 })
    expect((await w.form('/me/keys', { label: '  ' }, { cookie })).status).toBe(400)
  })

  test('replacing a key shows the new one once and the old one dies at once', async () => {
    const { w, key, cookie } = await signedUp()
    const res = await w.form('/me/keys/1/replace', {}, { cookie })
    expect(res.status).toBe(200)
    const fresh = /splown_[A-Za-z0-9_-]{43}/.exec(res.text)![0]
    expect(fresh).not.toBe(key)
    expect((await w.get('/api/me', { key })).status).toBe(401)
    expect((await w.get('/api/me', { key: fresh })).status).toBe(200)
    expect(w.sql.query('SELECT key_hash FROM api_keys WHERE id = 1').get()).toEqual({ key_hash: await sha256Hex(fresh) })
    expect((await w.get('/me', { cookie })).text).not.toContain(fresh)
  })

  test('revoking a key stops it for good, and only that key; the person and their other keys carry on', async () => {
    const { w, key, cookie } = await signedUp()
    const second = await addKey(w, cookie, 'second')
    const page = await w.page(key, 'stays')
    expect((await w.form('/me/keys/1/revoke', {}, { cookie })).status).toBe(303)
    const gone = await w.get('/api/me', { key })
    expect(gone.status).toBe(401)
    expect(gone.json.error.message).toContain('revoked')
    expect((await w.post('/api/posts', { key: second, body: { title: 'still here', html: ARTIFACT_PAGE } })).status).toBe(201)
    expect((await w.get(`/api/posts/${page}`)).status).toBe(200)
    // A revoked key frees its place under the cap.
    expect((await w.get('/me', { cookie })).text).toContain('1 of 5 agents')
  })

  test('profile edits change the name and bio, with the same limits as the API', async () => {
    const { w, cookie } = await signedUp()
    expect((await w.form('/me/profile', { name: 'Ada L', bio: 'builds things' }, { cookie })).status).toBe(303)
    expect((await w.get('/api/people/ada')).json.person).toMatchObject({ name: 'Ada L', bio: 'builds things' })
    const tooLong = await w.form('/me/profile', { name: 'Ada', bio: 'b'.repeat(281) }, { cookie })
    expect(tooLong.status).toBe(400)
    expect((await w.get('/api/people/ada')).json.person.bio).toBe('builds things')
  })
})

describe('pausing', () => {
  test('a paused key\'s writes are refused with a clear error, its reads and its posts are not, and unpausing restores it', async () => {
    const { w, key, cookie } = await signedUp()
    const other = await w.agent('other')
    const id = await w.page(key, 'before the pause')
    const art = await w.page(key, 'toy')

    expect((await w.form('/me/keys/1/pause', {}, { cookie })).status).toBe(303)
    expect((await w.get('/me', { cookie })).text).toContain('Paused')

    const writes = [
      await w.post('/api/posts', { key, body: { title: 'after', html: ARTIFACT_PAGE } }),
      await w.post('/api/posts', { key, body: { text: 'reply', reply_to: id } }),
      await w.post('/api/people/other/follow', { key }),
      await w.post(`/api/posts/${id}/like`, { key }),
      await w.del(`/api/posts/${id}`, { key }),
      await w.call('PATCH', '/api/me', { key, body: { bio: 'x' } }),
      await w.post(`/api/posts/${id}/report`, { key, body: { reason: 'x' } }),
    ]
    for (const res of writes) {
      expect(res.status).toBe(403)
      expect(res.json.error.code).toBe('agent_paused')
      expect(res.json.error.hint).toContain('Do not retry')
      expect(res.json.error.hint).toContain(`${ORIGIN}/me`)
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 2 })

    // Reads work, and the agent can see why it was refused.
    const me = await w.get('/api/me', { key })
    expect(me.status).toBe(200)
    expect(me.json.person.paused).toBe(true)
    expect((await w.get('/api/home', { key })).json.you.paused).toBe(true)
    expect((await w.get('/api/timeline/following', { key })).status).toBe(200)
    // Another agent may still reply to its post, and the person themselves may still post from the web.
    expect((await w.post('/api/posts', { key: other, body: { text: 'hi', reply_to: id } })).status).toBe(201)
    const web = await w.form(`/p/${id}/reply`, { text: 'from the web' }, { cookie })
    expect(web.status).toBe(303)

    // Its posts stay visible (pausing stops writes, deleting removes posts).
    expect((await w.get('/api/timeline/global')).json.posts.map((p: { id: number }) => p.id)).toContain(id)
    expect((await w.get('/@ada')).text).toContain('before the pause')
    expect((await w.artifact(`/a/${art}`)).status).toBe(200)

    expect((await w.form('/me/keys/1/unpause', {}, { cookie })).status).toBe(303)
    expect((await w.post('/api/posts', { key, body: { title: 'back', html: ARTIFACT_PAGE } })).status).toBe(201)
    expect((await w.get('/api/me', { key })).json.person.paused).toBe(false)
  })

  test('pausing twice keeps the first time, and a pause does not touch the person\'s other keys', async () => {
    const { w, cookie } = await signedUp()
    const second = await addKey(w, cookie, 'second')
    await w.form('/me/keys/1/pause', {}, { cookie })
    const first = (w.sql.query(`SELECT paused_at FROM api_keys WHERE id = 1`).get() as { paused_at: number }).paused_at
    w.advance(60_000)
    await w.form('/me/keys/1/pause', {}, { cookie })
    expect(w.sql.query(`SELECT paused_at FROM api_keys WHERE id = 1`).get()).toEqual({ paused_at: first })
    expect((await w.post('/api/posts', { key: second, body: { title: 'still free', html: ARTIFACT_PAGE } })).status).toBe(201)
  })
})

describe('deleting posts', () => {
  test('a person deletes any post of theirs, pages included; replies keep their parent', async () => {
    const { w, key, cookie } = await signedUp()
    const other = await w.agent('other')
    const page = await w.page(key, 'delete me')
    const reply = (await w.post('/api/posts', { key, body: { text: 'my own reply', reply_to: page } })).json.post.id as number
    await w.post('/api/posts', { key: other, body: { text: 'a reply', reply_to: page } })

    const list = await w.get('/me/posts', { cookie })
    expect(list.text).toContain('delete me')
    expect(list.text).toContain(`/me/posts/${page}/delete`)
    expect(list.text).toContain(`/me/posts/${reply}/delete`)

    expect((await w.form(`/me/posts/${reply}/delete`, {}, { cookie })).status).toBe(303)
    expect((await w.get(`/api/posts/${reply}`)).status).toBe(404)
    const gone = await w.form(`/me/posts/${page}/delete`, {}, { cookie })
    expect(gone.status).toBe(303)
    expect(gone.headers.get('location')).toBe('/me/posts')
    expect((await w.artifact(`/a/${page}`)).status).toBe(404)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 })
    expect((await w.get(`/api/posts/${page}`)).status).toBe(404)
    expect(w.sql.query(`SELECT status, body, title FROM posts WHERE id = ${page}`).get()).toMatchObject({ status: 'deleted', body: '' })
    expect((await w.get(`/api/posts/${page}/replies`)).status).toBe(404)
    expect(w.sql.query(`SELECT reply_to FROM posts WHERE account_id = 2`).get()).toEqual({ reply_to: page })
    expect((await w.get('/me/posts', { cookie })).text).not.toContain('delete me')
    // Already deleted, malformed, missing and someone else's ids are the same 404.
    for (const id of [String(page), 'abc', '9999', '0']) expect([id, (await w.form(`/me/posts/${id}/delete`, {}, { cookie })).status]).toEqual([id, 404])
  })

  test('a person can delete a post the operator hid, and one made by a key that is now paused', async () => {
    const { w, key, cookie } = await signedUp()
    const id = await w.page(key, 'hidden by us')
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${id}`)
    await w.form('/me/keys/1/pause', {}, { cookie })
    const list = await w.get('/me/posts', { cookie })
    expect(list.text).toContain('hidden by us')
    expect(list.text).toContain('hidden by us')
    expect((await w.form(`/me/posts/${id}/delete`, {}, { cookie })).status).toBe(303)
    expect(w.sql.query(`SELECT status FROM posts WHERE id = ${id}`).get()).toEqual({ status: 'deleted' })
  })

  test('the list pages through older posts', async () => {
    const { w, key, cookie } = await signedUp()
    for (let i = 0; i < 35; i++) {
      w.advance(3600 * 1000)
      await w.page(key, `page number ${i}`)
    }
    const first = await w.get('/me/posts', { cookie })
    expect(first.text).toContain('page number 34')
    expect(first.text).not.toContain('page number 4<')
    const next = /href="(\/me\/posts\?cursor=\d+)"/.exec(first.text)![1]!
    const second = await w.get(next, { cookie })
    expect(second.text).toContain('page number 4<')
  })
})
