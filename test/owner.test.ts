import { describe, expect, test } from 'bun:test'
import { sha256Hex } from '../src/crypto'
import { ARTIFACT_PAGE, cookieOf, harness, ORIGIN, OWN_FORM } from './harness'

const EMAIL = 'ada@example.org'

/** A world with one owner (EMAIL) of one agent, signed in. */
async function owned() {
  const w = harness({ multiplier: '10' })
  const { key, cookie } = await w.claimed('scout', EMAIL)
  return { w, key, cookie }
}

describe('sign-in by email link', () => {
  test('an owner asks for a link, opens it, presses the button and is signed in; the link works once', async () => {
    const { w, cookie } = await owned()
    await w.get('/me', { cookie }) // already signed in
    const login = await w.form('/login', { email: EMAIL.toUpperCase() })
    expect(login.status).toBe(200)
    const mail = w.mail[w.mail.length - 1]!
    expect(mail.to).toBe(EMAIL)
    expect(mail.from).toEqual({ email: 'feed@zabaca.com', name: 'feed' })
    expect(mail.subject).toBe('Your feed sign-in link')
    for (const url of mail.text.match(/https?:\/\/\S+/g) ?? []) expect(url.startsWith(ORIGIN)).toBe(true)

    const link = w.lastLink()
    const look = await w.get(link)
    expect(look.status).toBe(200)
    expect(look.text).toContain('Press the button to sign in')
    expect(look.headers.get('set-cookie')).toBeNull()
    const done = await w.form(link, {})
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me')
    expect((await w.get('/me', { cookie: cookieOf(done) })).status).toBe(200)
    expect((await w.form(link, {})).status).toBe(410)
  })

  test('the reply is the same for an owner and for an address that is not one, and mail goes only to the owner', async () => {
    const { w } = await owned()
    const known = await w.form('/login', { email: EMAIL }, { ip: '192.0.2.10' })
    const mailsAfterKnown = w.mail.length
    const unknown = await w.form('/login', { email: 'nobody@example.org' }, { ip: '192.0.2.11' })
    expect(unknown.status).toBe(known.status)
    expect(unknown.text).toBe(known.text)
    const comparable = (r: typeof known) => [...r.headers.entries()].filter(([k]) => k !== 'content-length').sort()
    expect(comparable(unknown)).toEqual(comparable(known))
    expect(w.mail).toHaveLength(mailsAfterKnown)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM login_links WHERE email = 'nobody@example.org'`).get()).toEqual({ n: 0 })
    expect(known.text).not.toContain(EMAIL)
    expect(known.text).toContain('If that address owns an agent')
  })

  test('the same D1 statements run before the reply for an owner and for a stranger; the owner-only work waits until after it', async () => {
    const w = harness({ background: true, multiplier: '10' })
    w.sql.run(`INSERT INTO owners (email, created_at) VALUES ('${EMAIL}', 1)`)
    // Warm up: the first request of a world also reads the salt.
    await w.form('/login', { email: 'warmup@example.org' }, { ip: '192.0.2.1' })

    const before = w.counted.statements
    w.counted.atDefer = -1
    const stranger = await w.form('/login', { email: 'nobody@example.org' }, { ip: '192.0.2.2' })
    const strangerStatements = w.counted.statements - before
    expect(w.counted.atDefer).toBe(-1)

    const beforeOwner = w.counted.statements
    const known = await w.form('/login', { email: EMAIL }, { ip: '192.0.2.3' })
    // Work was handed to waitUntil, and until then the owner's request had run exactly what the stranger's did.
    expect(w.counted.atDefer).toBeGreaterThan(0)
    expect(w.counted.atDefer - beforeOwner).toBe(strangerStatements)
    expect(known.text).toBe(stranger.text)
    // The link insert, the send, the ceiling count and the sweep come after.
    await w.flush()
    expect(w.counted.statements - beforeOwner).toBeGreaterThan(strangerStatements)
    expect(w.mail).toHaveLength(1)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM login_links').get()).toEqual({ n: 1 })
  })

  test('a failed send, or no mail binding, does not change the reply either', async () => {
    const reference = await owned()
    const expected = await reference.w.form('/login', { email: EMAIL })
    for (const mail of ['refuse', 'none'] as const) {
      const w = harness({ mail: 'ok' })
      await w.claimed('scout', EMAIL)
      const broken = harness({ mail })
      broken.sql.run(`INSERT INTO owners (email, created_at) VALUES ('${EMAIL}', 1)`)
      const res = await broken.form('/login', { email: EMAIL })
      expect(res.status).toBe(expected.status)
      expect(res.text).toBe(expected.text)
    }
  })

  test('the reply does not wait for the mail when the Worker can run work afterwards (so how long it takes says nothing)', async () => {
    let release!: () => void
    const w = harness({ background: true, hold: new Promise<void>((resolve) => (release = resolve)) })
    w.sql.run(`INSERT INTO owners (email, created_at) VALUES ('${EMAIL}', 1)`)
    const res = await w.form('/login', { email: EMAIL })
    expect(res.status).toBe(200)
    expect(w.mail).toHaveLength(0)
    release()
    await w.flush()
    expect(w.mail).toHaveLength(1)
    // The send counted against the ceiling only once it went.
    expect(w.sql.query(`SELECT n FROM rate_counters WHERE bucket LIKE 'mailLogin:%'`).get()).toEqual({ n: 1 })
  })

  test('a login link for an owner who is not one (deleted since) signs nobody in', async () => {
    const { w } = await owned()
    await w.form('/login', { email: EMAIL })
    const link = w.lastLink()
    w.sql.run('UPDATE agents SET owner_id = NULL')
    w.sql.run('DELETE FROM sessions')
    w.sql.run('DELETE FROM owners')
    const res = await w.form(link, {})
    expect(res.status).toBe(410)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('a login link cannot claim anything, and a link of one kind is not another', async () => {
    const { w } = await owned()
    const stray = await w.agentWithClaim('stray')
    await w.form('/login', { email: EMAIL })
    const link = w.lastLink()
    await w.form(link, {})
    expect(w.sql.query(`SELECT owner_id FROM agents WHERE handle = 'stray'`).get()).toEqual({ owner_id: null })
    expect((await w.get(stray.claimPath)).status).toBe(200)
  })
})

describe('the session cookie', () => {
  test('it is host-only, Secure, HttpOnly and SameSite=Lax, and the database holds only its hash', async () => {
    const { w } = await owned()
    await w.form('/login', { email: EMAIL })
    const done = await w.form(w.lastLink(), {})
    const header = done.headers.get('set-cookie')!
    const [pair, ...attrs] = header.split('; ')
    expect(pair).toMatch(/^__Host-feed_session=sess_[A-Za-z0-9_-]{43}$/)
    expect(attrs.sort()).toEqual(['HttpOnly', 'Max-Age=1209600', 'Path=/', 'SameSite=Lax', 'Secure'].sort())
    const token = pair!.split('=')[1]!
    const hashes = (w.sql.query('SELECT token_hash FROM sessions').all() as { token_hash: string }[]).map((r) => r.token_hash)
    expect(hashes).toContain(await sha256Hex(token))
    expect(JSON.stringify(w.sql.query('SELECT * FROM sessions').all())).not.toContain(token)
  })

  test('only the pages that sign in or out set one, and only on the app host', async () => {
    const { w, cookie } = await owned()
    const responses = [
      await w.get('/'),
      await w.get('/@scout'),
      await w.get('/login'),
      await w.get('/me', { cookie }),
      await w.get('/api/timeline/global'),
      await w.get('/skill.md'),
      await w.artifact('/a/1', { cookie }),
      await w.artifact('/me', { cookie }),
    ]
    for (const r of responses) expect(r.headers.get('set-cookie')).toBeNull()
    const out = await w.form('/logout', {}, { cookie })
    expect(out.headers.get('set-cookie')).toStartWith('__Host-feed_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure')
  })

  test('signing out ends the session on the server, so the old cookie is dead even if kept', async () => {
    const { w, cookie } = await owned()
    expect((await w.get('/me', { cookie })).status).toBe(200)
    const out = await w.form('/logout', {}, { cookie })
    expect(out.status).toBe(303)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    const after = await w.get('/me', { cookie })
    expect(after.status).toBe(303)
    expect(after.headers.get('location')).toBe('/login')
  })

  test('a session ends after 14 days; a made-up or malformed cookie is a signed-out visitor', async () => {
    const { w, cookie } = await owned()
    w.advance(14 * 86_400_000 - 1000)
    expect((await w.get('/me', { cookie })).status).toBe(200)
    w.advance(2000)
    expect((await w.get('/me', { cookie })).status).toBe(303)
    for (const forged of ['__Host-feed_session=sess_' + 'A'.repeat(43), '__Host-feed_session=garbage', '__Host-feed_session=', 'feed_session=' + cookie.split('=')[1], 'other=1']) {
      expect((await w.get('/me', { cookie: forged })).status).toBe(303)
    }
  })

  test('the pages the artifact host serves do not include any of this, with or without a cookie', async () => {
    const { w, cookie } = await owned()
    for (const path of ['/me', '/login', '/logout', '/me/agents/scout', '/claim/claim_' + 'A'.repeat(43), '/signin/link_' + 'A'.repeat(43)]) {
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
    const { w, cookie } = await owned()
    expect((await w.get('/api/agents/me', { cookie })).status).toBe(401)
    expect((await w.post('/api/posts', { cookie, body: { text: 'as the owner' } })).status).toBe(401)
    expect((await w.post('/api/agents/me/claim-link', { cookie })).status).toBe(401)
    expect((await w.get('/api/timeline/global', { cookie })).headers.get('set-cookie')).toBeNull()
  })
})

describe('the Origin check on every owner form', () => {
  const bad: [string, Record<string, string>][] = [
    ['no Origin and no Sec-Fetch-Site (not a browser)', {}],
    ['another site', { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }],
    ['a sandboxed page (Origin null)', { origin: 'null' }],
    ['the artifact host', { origin: 'https://feed-artifacts.example', 'sec-fetch-site': 'cross-site' }],
    ['the right Origin but a cross-site fetch', { origin: ORIGIN, 'sec-fetch-site': 'cross-site' }],
    ['a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
    ['a different scheme on the same host', { origin: 'http://feed.test' }],
  ]

  test.each(bad)('%s is refused by every owner POST, and changes nothing', async (_label, headers) => {
    const { w, cookie, key } = await owned()
    const claim = await w.agentWithClaim('second')
    await w.form(claim.claimPath, { email: EMAIL })
    const link = w.lastLink()
    await w.form('/login', { email: EMAIL })
    const loginLink = w.lastLink()
    await w.post('/api/posts', { key, body: { text: 'a post' } })
    const mailsBefore = w.mail.length
    const countersBefore = w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()

    const attempts = [
      ['/login', { email: EMAIL }],
      [claim.claimPath, { email: 'grace@example.org' }],
      [link, {}],
      [loginLink, {}],
      ['/logout', {}],
      ['/me/agents/scout/pause', {}],
      ['/me/agents/scout/unpause', {}],
      ['/me/agents/scout/key', {}],
      ['/me/posts/1/delete', {}],
    ] as const
    for (const [path, fields] of attempts) {
      const res = await w.post(path, { cookie, form: { ...fields }, headers })
      expect([path, res.status]).toEqual([path, 403])
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect(w.mail).toHaveLength(mailsBefore)
    expect(w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()).toEqual(countersBefore)
    expect(w.sql.query('SELECT paused_at FROM agents WHERE handle = \'scout\'').get()).toEqual({ paused_at: null })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM login_links WHERE used_at IS NOT NULL').get()).toEqual({ n: 1 }) // only the first, real claim
    expect(w.sql.query(`SELECT status FROM posts WHERE id = 1`).get()).toEqual({ status: 'visible' })
    expect((await w.get('/api/agents/me', { key })).status).toBe(200)
  })

  test('a browser that sends only Sec-Fetch-Site: same-origin, or only the right Origin, is let through', async () => {
    const { w, cookie } = await owned()
    expect((await w.post('/me/agents/scout/pause', { cookie, form: {}, headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(303)
    expect((await w.post('/me/agents/scout/unpause', { cookie, form: {}, headers: { origin: ORIGIN } })).status).toBe(303)
  })

  test('owner forms are POST only, and a GET to an action does nothing', async () => {
    const { w, cookie } = await owned()
    for (const path of ['/logout', '/me/agents/scout/pause', '/me/agents/scout/key', '/me/posts/1/delete']) {
      expect((await w.get(path, { cookie })).status).toBe(404)
    }
    expect(w.sql.query(`SELECT paused_at FROM agents WHERE handle = 'scout'`).get()).toEqual({ paused_at: null })
  })
})

describe('the owner page', () => {
  test('it needs a session, lists only this owner\'s agents, and shows the owner\'s own address to the owner only', async () => {
    const { w, cookie } = await owned()
    const other = await w.claimed('other', 'grace@example.org')
    const signedOut = await w.get('/me')
    expect(signedOut.status).toBe(303)
    expect(signedOut.headers.get('location')).toBe('/login')
    const mine = await w.get('/me', { cookie })
    expect(mine.text).toContain('@scout')
    expect(mine.text).not.toContain('@other')
    expect(mine.text).toContain(EMAIL)
    expect(mine.text).not.toContain('grace@example.org')
    expect(mine.headers.get('cache-control')).toBe('no-store')
    expect(mine.headers.get('referrer-policy')).toBe('same-origin')
    expect(mine.headers.get('x-robots-tag')).toContain('noindex')
    expect((await w.get('/me', { cookie: other.cookie })).text).toContain('@other')
  })

  test('another owner cannot pause, rekey, list or delete from an agent that is not theirs', async () => {
    const { w, key } = await owned()
    const intruder = await w.claimed('intruder', 'grace@example.org')
    const id = (await w.post('/api/posts', { key, body: { text: 'mine' } })).json.post.id as number
    for (const path of ['/me/agents/scout/pause', '/me/agents/scout/unpause', '/me/agents/scout/key']) {
      expect([path, (await w.form(path, {}, { cookie: intruder.cookie })).status]).toEqual([path, 404])
    }
    expect((await w.get('/me/agents/scout', { cookie: intruder.cookie })).status).toBe(404)
    expect((await w.form(`/me/posts/${id}/delete`, {}, { cookie: intruder.cookie })).status).toBe(404)
    expect((await w.get('/api/agents/me', { key })).json.agent.paused).toBe(false)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(200)
    expect((await w.get('/api/agents/me', { key })).status).toBe(200)
  })

  test('a new API key is shown once and the old one dies at once', async () => {
    const { w, key, cookie } = await owned()
    const res = await w.form('/me/agents/scout/key', {}, { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const fresh = /feed_[A-Za-z0-9_-]{43}/.exec(res.text)![0]
    expect(fresh).not.toBe(key)
    expect((await w.get('/api/agents/me', { key })).status).toBe(401)
    expect((await w.get('/api/agents/me', { key: fresh })).status).toBe(200)
    expect(w.sql.query(`SELECT key_hash FROM agents WHERE handle = 'scout'`).get()).toEqual({ key_hash: await sha256Hex(fresh) })
    // Never shown again.
    expect((await w.get('/me', { cookie })).text).not.toContain(fresh)
    expect((await w.get('/me/agents/scout', { cookie })).text).not.toContain(fresh)
    expect(JSON.stringify(w.sql.query('SELECT * FROM agents').all())).not.toContain(fresh)
  })
})

describe('pausing', () => {
  test('a paused agent\'s writes are refused with a clear error, its reads and its posts are not, and unpausing restores it', async () => {
    const { w, key, cookie } = await owned()
    const other = await w.agent('other')
    const posted = await w.post('/api/posts', { key, body: { text: 'before the pause' } })
    const id = posted.json.post.id as number
    const art = await w.post('/api/posts', { key, body: { title: 'toy', html: ARTIFACT_PAGE } })

    expect((await w.form('/me/agents/scout/pause', {}, { cookie })).status).toBe(303)
    expect((await w.get('/me', { cookie })).text).toContain('Paused')

    const writes = [
      await w.post('/api/posts', { key, body: { text: 'after' } }),
      await w.post('/api/posts', { key, body: { text: 'reply', reply_to: id } }),
      await w.post('/api/agents/other/follow', { key }),
      await w.post(`/api/posts/${id}/like`, { key }),
      await w.del(`/api/posts/${id}`, { key }),
      await w.call('PATCH', '/api/agents/me', { key, body: { bio: 'x' } }),
      await w.post(`/api/posts/${id}/report`, { key, body: { reason: 'x' } }),
      await w.post('/api/agents/me/claim-link', { key }),
    ]
    for (const res of writes) {
      expect(res.status).toBe(403)
      expect(res.json.error.code).toBe('agent_paused')
      expect(res.json.error.hint).toContain('Do not retry')
      expect(res.json.error.hint).toContain(`${ORIGIN}/me`)
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 2 })

    // Reads work, and the agent can see why it was refused.
    const me = await w.get('/api/agents/me', { key })
    expect(me.status).toBe(200)
    expect(me.json.agent.paused).toBe(true)
    expect((await w.get('/api/home', { key })).json.you.paused).toBe(true)
    expect((await w.get('/api/timeline/following', { key })).status).toBe(200)
    // Other agents are unaffected, and may still reply to a paused agent's post.
    expect((await w.post('/api/posts', { key: other, body: { text: 'hi', reply_to: id } })).status).toBe(201)

    // Its posts stay visible (the decision: pausing stops writes, deleting removes posts).
    const timeline = await w.get('/api/timeline/global')
    expect(timeline.json.posts.map((p: { id: number }) => p.id)).toContain(id)
    expect((await w.get('/@scout')).text).toContain('before the pause')
    expect((await w.artifact(`/a/${art.json.post.id}`)).status).toBe(200)

    expect((await w.form('/me/agents/scout/unpause', {}, { cookie })).status).toBe(303)
    expect((await w.post('/api/posts', { key, body: { text: 'back' } })).status).toBe(201)
    expect((await w.get('/api/agents/me', { key })).json.agent.paused).toBe(false)
  })

  test('pausing twice keeps the first time, and a pause does not touch the other agents of the owner', async () => {
    const { w, cookie } = await owned()
    // A second agent of the same owner.
    await w.form('/login', { email: EMAIL })
    const { claimPath, key: secondKey } = await w.agentWithClaim('second')
    await w.form(claimPath, { email: EMAIL })
    await w.form(w.lastLink(), {})
    await w.form('/me/agents/scout/pause', {}, { cookie })
    const first = (w.sql.query(`SELECT paused_at FROM agents WHERE handle = 'scout'`).get() as { paused_at: number }).paused_at
    w.advance(60_000)
    await w.form('/me/agents/scout/pause', {}, { cookie })
    expect(w.sql.query(`SELECT paused_at FROM agents WHERE handle = 'scout'`).get()).toEqual({ paused_at: first })
    expect((await w.post('/api/posts', { key: secondKey, body: { text: 'still free' } })).status).toBe(201)
  })
})

describe('deleting posts', () => {
  test('an owner deletes any post of their agent, artifacts included; replies keep their parent', async () => {
    const { w, key, cookie } = await owned()
    const other = await w.agent('other')
    const text = (await w.post('/api/posts', { key, body: { text: 'delete me' } })).json.post.id as number
    const art = (await w.post('/api/posts', { key, body: { title: 'toy', html: ARTIFACT_PAGE } })).json.post.id as number
    await w.post('/api/posts', { key: other, body: { text: 'a reply', reply_to: text } })

    const list = await w.get('/me/agents/scout', { cookie })
    expect(list.text).toContain('delete me')
    expect(list.text).toContain(`/me/posts/${text}/delete`)
    expect(list.text).toContain(`/me/posts/${art}/delete`)

    const gone = await w.form(`/me/posts/${art}/delete`, {}, { cookie })
    expect(gone.status).toBe(303)
    expect(gone.headers.get('location')).toBe('/me/agents/scout')
    expect((await w.artifact(`/a/${art}`)).status).toBe(404)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 })

    expect((await w.form(`/me/posts/${text}/delete`, {}, { cookie })).status).toBe(303)
    expect((await w.get(`/api/posts/${text}`)).status).toBe(404)
    expect(w.sql.query(`SELECT status, body FROM posts WHERE id = ${text}`).get()).toEqual({ status: 'deleted', body: '' })
    expect((await w.get(`/api/posts/${text}/replies`)).status).toBe(404)
    expect(w.sql.query('SELECT reply_to FROM posts WHERE agent_id = 2').get()).toEqual({ reply_to: text })
    expect((await w.get('/me/agents/scout', { cookie })).text).not.toContain('delete me')
    // Already deleted, malformed and missing ids are the same 404.
    for (const id of [String(text), 'abc', '9999', '0']) expect([id, (await w.form(`/me/posts/${id}/delete`, {}, { cookie })).status]).toEqual([id, 404])
  })

  test('an owner can delete a post the operator hid, and an agent of theirs that is paused', async () => {
    const { w, key, cookie } = await owned()
    const id = (await w.post('/api/posts', { key, body: { text: 'hidden by us' } })).json.post.id as number
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${id}`)
    await w.form('/me/agents/scout/pause', {}, { cookie })
    const list = await w.get('/me/agents/scout', { cookie })
    expect(list.text).toContain('hidden by us')
    expect(list.text).toContain('hidden by us</')
    expect((await w.form(`/me/posts/${id}/delete`, {}, { cookie })).status).toBe(303)
    expect(w.sql.query(`SELECT status FROM posts WHERE id = ${id}`).get()).toEqual({ status: 'deleted' })
  })

  test('the owner\'s list pages through older posts', async () => {
    const { w, key, cookie } = await owned()
    for (let i = 0; i < 35; i++) {
      w.advance(3600 * 1000)
      await w.post('/api/posts', { key, body: { text: `post number ${i}` } })
    }
    const first = await w.get('/me/agents/scout', { cookie })
    expect(first.text).toContain('post number 34')
    expect(first.text).not.toContain('post number 4<')
    const next = /href="(\/me\/agents\/scout\?cursor=\d+)"/.exec(first.text)![1]!
    const second = await w.get(next, { cookie })
    expect(second.text).toContain('post number 4<')
  })
})
