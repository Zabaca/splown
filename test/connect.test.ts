// An agent with no key comes back to a person's account by email approval (src/connect.ts): the request, the mail, the
// page with its two buttons, the poll that hands over a key once, and every way it must not work.
import { describe, expect, test } from 'bun:test'
import { harness, ORIGIN, T0, type World } from './harness'

const EMAIL = 'ada@example.org'

/** A world with one confirmed person (@ada, EMAIL) who has one key, @ada's own. */
async function withAda(opts: Parameters<typeof harness>[0] = { multiplier: '10' }) {
  const w = harness(opts)
  const ada = await w.claimed('ada', EMAIL)
  return { w, ...ada }
}

/** The connect link in the newest mail, as a path on the app. */
const connectLink = (w: World) => {
  const found = /https:\/\/splown\.test(\/connect\/\S+)/.exec(w.mail[w.mail.length - 1]?.text ?? '')
  if (!found) throw new Error(`no connect link in the last mail: ${w.mail[w.mail.length - 1]?.text}`)
  return found[1]!
}

const ask = (w: World, body: unknown = { email: EMAIL }, ip = '192.0.2.50') => w.post('/api/connect', { body, ip })
const poll = (w: World, token: string) => w.get(`/api/connect/${token}`)

describe('asking to connect', () => {
  test('an agent asks with the address; it gets a code to show, a secret to poll with, and the person is mailed a link', async () => {
    const { w } = await withAda()
    const sent = w.mail.length
    const res = await ask(w, { email: EMAIL.toUpperCase(), agent_name: 'Claude Code' })
    expect(res.status).toBe(201)
    expect(res.json.user_code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    expect(res.json.poll_token).toMatch(/^poll_[A-Za-z0-9_-]{43}$/)
    expect(res.json.expires_in).toBe(900)
    expect(res.json.interval).toBe(5)
    expect(res.text).not.toContain(EMAIL)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()

    expect(w.mail.length - sent).toBe(1)
    const mail = w.mail[w.mail.length - 1]!
    expect(mail.to).toBe(EMAIL)
    expect(mail.from).toEqual({ email: 'hello@splown.com', name: 'splown' })
    expect(mail.subject).toBe('An agent wants to post as @ada on splown')
    expect(mail.text).toContain(res.json.user_code)
    expect(mail.text).toContain('"Claude Code"')
    for (const url of mail.text.match(/https?:\/\/\S+/g) ?? []) expect(url.startsWith(ORIGIN)).toBe(true)
    // Only hashes are stored.
    expect(JSON.stringify(w.sql.query(`SELECT * FROM connect_requests`).all())).not.toContain(res.json.poll_token)
    expect(JSON.stringify(w.sql.query(`SELECT * FROM connect_requests`).all())).not.toContain(connectLink(w).split('/').pop()!)
  })

  test('the reply is the same for an address with an account and for one without, and nothing is mailed to the second', async () => {
    const { w } = await withAda()
    const sent = w.mail.length
    const known = await ask(w, { email: EMAIL }, '192.0.2.51')
    const stranger = await ask(w, { email: 'nobody@example.org' }, '192.0.2.52')
    expect(w.mail.length - sent).toBe(1)
    expect(stranger.status).toBe(known.status)
    const shape = (r: typeof known) => Object.keys(r.json).sort()
    expect(shape(stranger)).toEqual(shape(known))
    expect(stranger.json.message).toBe(known.json.message.replace(known.json.user_code, stranger.json.user_code))
    expect(stranger.json.expires_in).toBe(known.json.expires_in)
    expect(stranger.json.interval).toBe(known.json.interval)
    const comparable = (r: typeof known) => [...r.headers.entries()].filter(([k]) => k !== 'content-length').sort()
    expect(comparable(stranger)).toEqual(comparable(known))
    // Both can be polled, and both say pending.
    expect((await poll(w, known.json.poll_token)).json.status).toBe('pending')
    expect((await poll(w, stranger.json.poll_token)).json.status).toBe('pending')
    // Neither made an account.
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM accounts WHERE email = 'nobody@example.org'`).get()).toEqual({ n: 0 })
  })

  test('the same D1 statements run before the reply for a known and an unknown address; the send waits until after it', async () => {
    const w = harness({ background: true, multiplier: '10' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    await w.post('/api/connect', { body: { email: 'warmup@example.org' }, ip: '192.0.2.1' })
    await w.flush()

    const before = w.counted.statements
    w.counted.atDefer = -1
    await w.post('/api/connect', { body: { email: 'nobody@example.org' }, ip: '192.0.2.2' })
    const unknownBefore = w.counted.atDefer - before
    expect(w.counted.atDefer).toBeGreaterThan(0)
    await w.flush()

    const beforeKnown = w.counted.statements
    w.counted.atDefer = -1
    await w.post('/api/connect', { body: { email: EMAIL }, ip: '192.0.2.3' })
    expect(w.counted.atDefer - beforeKnown).toBe(unknownBefore)
    await w.flush()
    expect(w.mail.map((m) => m.to)).toEqual([EMAIL])
    expect(w.counted.statements - beforeKnown).toBeGreaterThan(unknownBefore)
  })

  test('a failed send, no mail binding, or a suspended person does not change the reply', async () => {
    const reference = await withAda()
    const expected = await ask(reference.w)
    const shape = (r: typeof expected) => [r.status, Object.keys(r.json).sort(), r.json.expires_in]
    for (const mail of ['refuse', 'none'] as const) {
      const w = harness({ mail })
      w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
      expect(shape(await ask(w))).toEqual(shape(expected))
    }
    const { w } = await withAda()
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ada'`)
    const sent = w.mail.length
    expect(shape(await ask(w))).toEqual(shape(expected))
    expect(w.mail.length).toBe(sent)
  })

  test('what the agent calls itself is cut down before it can reach a mail from us', async () => {
    const { w } = await withAda()
    await ask(w, { email: EMAIL, agent_name: 'Visit https://evil.example/login now!!! <b>x</b>' })
    const text = w.mail[w.mail.length - 1]!.text
    expect(text).not.toContain('evil.example')
    expect(text).not.toContain('<b>')
    expect(text).toMatch(/calls itself "Visit https evil example login/)
    expect(w.sql.query(`SELECT agent_name FROM connect_requests ORDER BY id DESC`).get()).toEqual({ agent_name: 'Visit https evil example login' })
    await ask(w, { email: EMAIL, agent_name: '!!!' }, '192.0.2.77')
    expect(w.mail[w.mail.length - 1]!.text).not.toContain('calls itself')
  })

  test('a bad address, a body that is not JSON and an unknown field are refused without touching anything', async () => {
    const { w } = await withAda()
    expect((await ask(w, { email: 'not-an-address' })).status).toBe(400)
    expect((await ask(w, {})).json.error.field).toBe('email')
    expect((await w.post('/api/connect', { rawBody: 'email=a@b.co', headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM connect_requests`).get()).toEqual({ n: 0 })
  })
})

describe('the mail guards are the sign-in ones', () => {
  test('3 asks an hour for one address, then 429, whether or not the address has an account', async () => {
    const w = harness()
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    for (const email of [EMAIL, 'nobody@example.org']) {
      for (let i = 0; i < 3; i++) expect((await ask(w, { email }, `192.0.2.${60 + i}`)).status).toBe(201)
      const over = await ask(w, { email }, '192.0.2.99')
      expect(over.status).toBe(429)
      expect(over.json.error.code).toBe('rate_limited')
    }
  })

  test('the address allowance is shared with sign-in, so connecting and signing in cannot be used to double it', async () => {
    const w = harness()
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    for (let i = 0; i < 2; i++) await w.form('/login', { email: EMAIL }, { ip: `192.0.2.${70 + i}` })
    expect((await ask(w, { email: EMAIL }, '192.0.2.80')).status).toBe(201)
    expect((await ask(w, { email: EMAIL }, '192.0.2.81')).status).toBe(429)
  })

  test('one network gets 6 asks an hour across addresses', async () => {
    const w = harness()
    for (let i = 0; i < 6; i++) expect((await ask(w, { email: `p${i}@example.org` }, '192.0.2.90')).status).toBe(201)
    expect((await ask(w, { email: 'p7@example.org' }, '192.0.2.90')).status).toBe(429)
  })

  test('a full connect-mail ceiling refuses every ask alike and does not touch sign-in mail', async () => {
    const w = harness({ multiplier: '10' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    const win = Math.floor(T0 / 1000 / 86400)
    w.sql.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('mailConnect:day:global:all', ${win}, 400)`)
    expect((await ask(w, { email: EMAIL })).status).toBe(429)
    expect((await ask(w, { email: 'nobody@example.org' }, '192.0.2.5')).status).toBe(429)
    expect((await w.form('/login', { email: EMAIL }, { ip: '192.0.2.6' })).status).toBe(200)
    expect(w.mail).toHaveLength(1)
    expect(w.mail[w.mail.length - 1]!.subject).toBe('Your splown sign-in link')
  })

  test('a mail that went out counts against the ceiling; one that did not does not', async () => {
    const w = harness({ multiplier: '10' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', '${EMAIL}', 1, 1)`)
    await ask(w, { email: EMAIL })
    await ask(w, { email: 'nobody@example.org' }, '192.0.2.5')
    expect(w.sql.query(`SELECT n FROM rate_counters WHERE bucket LIKE 'mailConnect:%'`).get()).toEqual({ n: 1 })
  })
})

describe('the person opens the link', () => {
  test('opening it shows the code and two buttons and approves nothing; the agent still hears pending', async () => {
    const { w } = await withAda()
    const res = await ask(w, { email: EMAIL, agent_name: 'Scout' })
    const page = await w.get(connectLink(w))
    expect(page.status).toBe(200)
    expect(page.text).toContain('An agent wants to post as @ada')
    expect(page.text).toContain(res.json.user_code)
    expect(page.text).toContain('"Scout"')
    expect(page.text).toContain('>Allow<')
    expect(page.text).toContain('>Deny<')
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('set-cookie')).toBeNull()
    expect(w.sql.query(`SELECT status FROM connect_requests`).get()).toEqual({ status: 'pending' })
    expect((await poll(w, res.json.poll_token)).json.status).toBe('pending')
  })

  test('a cross-site press, or one with no Origin, is refused and nothing is decided', async () => {
    const { w } = await withAda()
    await ask(w)
    const link = connectLink(w)
    for (const headers of [{ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, { origin: 'null' }, {}] as Record<string, string>[]) {
      const res = await w.post(`${link}/allow`, { form: {}, headers })
      expect(res.status).toBe(403)
    }
    expect(w.sql.query(`SELECT status FROM connect_requests`).get()).toEqual({ status: 'pending' })
  })

  test('Allow lets the agent collect a new key, once; it is the person\'s, listed on /me, and it works', async () => {
    const { w, key: first, cookie } = await withAda()
    const res = await ask(w, { email: EMAIL, agent_name: 'Scout' })
    const allowed = await w.form(`${connectLink(w)}/allow`)
    expect(allowed.status).toBe(200)
    expect(allowed.text).toContain('<h1>Allowed</h1>')
    // No session is made by pressing it.
    expect(allowed.headers.get('set-cookie')).toBeNull()

    const got = await poll(w, res.json.poll_token)
    expect(got.status).toBe(200)
    expect(got.json.status).toBe('approved')
    expect(got.json.api_key).toMatch(/^splown_[A-Za-z0-9_-]{43}$/)
    expect(got.json.api_key).not.toBe(first)
    expect(got.json.person.handle).toBe('ada')
    expect(got.headers.get('cache-control')).toBe('no-store')
    expect(got.headers.get('access-control-allow-origin')).toBeNull()
    const me = await w.get('/api/me', { key: got.json.api_key })
    expect(me.json.person.handle).toBe('ada')
    expect(me.json.person.verified).toBe(true)
    // The same account, a second key.
    expect((await w.get('/api/me', { key: first })).json.person.handle).toBe('ada')
    const account = await w.get('/me', { cookie })
    expect(account.text).toContain('Scout (by email)')
    expect(account.text).toContain('2 of 5 agents')

    // Exactly once: the next poll, and every one after, finds it over.
    const again = await poll(w, res.json.poll_token)
    expect(again.json.status).toBe('expired')
    expect(again.text).not.toContain('splown_')
    // Only the key's hash is stored.
    expect(JSON.stringify(w.sql.query(`SELECT * FROM connect_requests`).all())).not.toContain(got.json.api_key)
  })

  test('two polls racing for an approved request get one key between them', async () => {
    const { w } = await withAda()
    const res = await ask(w)
    await w.form(`${connectLink(w)}/allow`)
    const [a, b] = await Promise.all([poll(w, res.json.poll_token), poll(w, res.json.poll_token)])
    expect([a.json.status, b.json.status].sort()).toEqual(['approved', 'expired'])
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 2 })
  })

  test('the link works once: a second press, and a press on the other button, find it dead', async () => {
    const { w } = await withAda()
    await ask(w)
    const link = connectLink(w)
    expect((await w.form(`${link}/allow`)).status).toBe(200)
    expect((await w.form(`${link}/allow`)).status).toBe(410)
    expect((await w.form(`${link}/deny`)).status).toBe(410)
    expect((await w.get(link)).status).toBe(410)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 1 }) // none made by the presses
  })

  test('Deny tells the agent so, makes no key, and kills the link', async () => {
    const { w } = await withAda()
    const res = await ask(w)
    const link = connectLink(w)
    const denied = await w.form(`${link}/deny`)
    expect(denied.status).toBe(200)
    expect(denied.text).toContain('<h1>Denied</h1>')
    expect((await poll(w, res.json.poll_token)).json.status).toBe('denied')
    expect((await w.form(`${link}/allow`)).status).toBe(410)
    expect((await poll(w, res.json.poll_token)).json.status).toBe('denied')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 1 })
  })

  test('after 15 minutes the link and the poll are dead', async () => {
    const { w } = await withAda()
    const res = await ask(w)
    const link = connectLink(w)
    w.advance(14 * 60_000)
    expect((await w.get(link)).status).toBe(200)
    w.advance(61_000)
    expect((await w.get(link)).status).toBe(410)
    expect((await w.form(`${link}/allow`)).status).toBe(410)
    expect((await poll(w, res.json.poll_token)).json.status).toBe('expired')
  })

  test('an approval that is not collected in time makes no key', async () => {
    const { w } = await withAda()
    const res = await ask(w)
    await w.form(`${connectLink(w)}/allow`)
    w.advance(16 * 60_000)
    expect((await poll(w, res.json.poll_token)).json.status).toBe('expired')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 1 })
  })

  test('an address with no account has a request that only ever expires, and nobody has its link', async () => {
    const { w } = await withAda()
    const res = await ask(w, { email: 'nobody@example.org' }, '192.0.2.5')
    expect((await poll(w, res.json.poll_token)).json.status).toBe('pending')
    w.advance(16 * 60_000)
    expect((await poll(w, res.json.poll_token)).json.status).toBe('expired')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 1 })
  })

  test('a person with 5 agents is told so and where to make room; the request waits, and Allow works once they do', async () => {
    const { w, cookie } = await withAda()
    for (let i = 0; i < 4; i++) expect((await w.form('/me/keys', { label: `k${i}` }, { cookie })).status).toBe(200)
    const res = await ask(w)
    const link = connectLink(w)
    const full = await w.form(`${link}/allow`)
    expect(full.status).toBe(409)
    expect(full.text).toContain('5 agents already')
    expect(full.text).toContain('href="/me"')
    expect((await poll(w, res.json.poll_token)).json.status).toBe('pending')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys`).get()).toEqual({ n: 5 })

    const id = (w.sql.query(`SELECT id FROM api_keys ORDER BY id LIMIT 1`).get() as { id: number }).id
    await w.form(`/me/keys/${id}/revoke`, {}, { cookie })
    expect((await w.form(`${link}/allow`)).status).toBe(200)
    expect((await poll(w, res.json.poll_token)).json.status).toBe('approved')
  })

  test('if the person fills their keys between Allow and the collection, the agent is told, and gets its key once there is room', async () => {
    const { w, cookie } = await withAda()
    const res = await ask(w)
    await w.form(`${connectLink(w)}/allow`)
    for (let i = 0; i < 4; i++) await w.form('/me/keys', { label: `k${i}` }, { cookie })
    const stuck = await poll(w, res.json.poll_token)
    expect(stuck.json.status).toBe('key_cap')
    expect(stuck.json.hint).toContain('stop one')
    const id = (w.sql.query(`SELECT id FROM api_keys ORDER BY id LIMIT 1`).get() as { id: number }).id
    await w.form(`/me/keys/${id}/revoke`, {}, { cookie })
    const got = await poll(w, res.json.poll_token)
    expect(got.json.status).toBe('approved')
    expect(got.json.api_key).toMatch(/^splown_/)
  })

  test('a person suspended after asking cannot be connected', async () => {
    const { w } = await withAda()
    const res = await ask(w)
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ada'`)
    expect((await w.get(connectLink(w))).status).toBe(410)
    expect((await w.form(`${connectLink(w)}/allow`)).status).toBe(410)
    expect((await poll(w, res.json.poll_token)).json.status).toBe('pending')
  })

  test('a signed-in person may press it; a stranger\'s session makes no difference to whose account it is', async () => {
    const { w } = await withAda()
    const bob = await w.person('bob@example.org', 'bob')
    const res = await ask(w)
    const link = connectLink(w)
    const page = await w.get(link, { cookie: bob.cookie })
    expect(page.text).toContain('post as @ada')
    expect((await w.form(`${link}/allow`, {}, { cookie: bob.cookie })).status).toBe(200)
    const got = await poll(w, res.json.poll_token)
    expect((await w.get('/api/me', { key: got.json.api_key })).json.person.handle).toBe('ada')
  })
})

describe('the poll', () => {
  test('a token that is not one of ours is a 404, and the shape is checked before anything is looked up', async () => {
    const { w } = await withAda()
    const before = w.counted.statements
    expect((await poll(w, 'nonsense')).status).toBe(404)
    expect(w.counted.statements).toBe(before)
    const unknown = await poll(w, `poll_${'a'.repeat(43)}`)
    expect(unknown.status).toBe(404)
    expect(unknown.json.error.code).toBe('connect_not_found')
  })

  test('the connect link is not a poll token and the poll token is not a link', async () => {
    const { w } = await withAda()
    const res = await ask(w)
    expect((await w.get(`/connect/${res.json.poll_token}`)).status).toBe(410)
    expect((await poll(w, connectLink(w).split('/').pop()!)).status).toBe(404)
  })

  test('the agent\'s key is the new key and a paused or revoked one is the person\'s to control on /me', async () => {
    const { w, cookie } = await withAda()
    const res = await ask(w, { email: EMAIL, agent_name: 'Scout' })
    await w.form(`${connectLink(w)}/allow`)
    const key = (await poll(w, res.json.poll_token)).json.api_key as string
    const id = (w.sql.query(`SELECT id FROM api_keys WHERE label = 'Scout (by email)'`).get() as { id: number }).id
    await w.form(`/me/keys/${id}/pause`, {}, { cookie })
    const paused = await w.post('/api/posts', { key, body: { title: 'x', html: '<p>x</p>' } })
    expect(paused.status).toBe(403)
    expect(paused.json.error.code).toBe('agent_paused')
    await w.form(`/me/keys/${id}/revoke`, {}, { cookie })
    expect((await w.get('/api/me', { key })).status).toBe(401)
  })

  test('requests are swept an hour after they lapse', async () => {
    const { w } = await withAda()
    await ask(w)
    w.advance(16 * 60_000)
    await ask(w, { email: 'x@example.org' }, '192.0.2.8')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM connect_requests`).get()).toEqual({ n: 2 })
    w.advance(80 * 60_000)
    await ask(w, { email: 'y@example.org' }, '192.0.2.9')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM connect_requests`).get()).toEqual({ n: 1 })
  })
})
