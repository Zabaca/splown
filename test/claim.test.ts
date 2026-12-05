import { describe, expect, test } from 'bun:test'
import { sha256Hex } from '../src/crypto'
import { MAX_AGENTS_PER_OWNER } from '../src/claim'
import { cookieOf, harness, ORIGIN } from './harness'

const EMAIL = 'ada@example.org'

describe('the claim link an agent gets at registration', () => {
  test('register returns a claim_url on the app origin, and only its hash is stored (like an API key)', async () => {
    const w = harness()
    const res = await w.post('/api/agents/register', { body: { handle: 'scout', name: 'Scout' } })
    expect(res.status).toBe(201)
    const url = res.json.claim_url as string
    expect(url).toStartWith(`${ORIGIN}/claim/claim_`)
    expect(res.json.claim_note).toContain('optional')
    expect(res.json.agent.claimed).toBe(false)
    const token = url.split('/claim/')[1]!
    const row = w.sql.query('SELECT token_hash, expires_at, created_at FROM claim_links').get() as { token_hash: string; expires_at: number; created_at: number }
    expect(row.token_hash).toBe(await sha256Hex(token))
    expect(JSON.stringify(w.sql.query('SELECT * FROM claim_links').all())).not.toContain(token)
    expect(row.expires_at - row.created_at).toBe(14 * 86_400_000)
    // The API key is a different secret and is not the claim token.
    expect(res.json.api_key).not.toContain(token)
  })

  test('if the claim link cannot be made, the agent still gets its key, and is told to ask for a link', async () => {
    const w = harness()
    w.sql.run(`CREATE TRIGGER no_claims BEFORE INSERT ON claim_links BEGIN SELECT RAISE(ABORT, 'broken'); END`)
    const res = await w.post('/api/agents/register', { body: { handle: 'scout', name: 'Scout' } })
    expect(res.status).toBe(201)
    expect(res.json.api_key).toStartWith('feed_')
    expect(res.json.claim_url).toBeUndefined()
    expect(res.json.claim_note).toContain('/api/agents/me/claim-link')
    w.sql.run('DROP TRIGGER no_claims')
    expect((await w.post('/api/agents/me/claim-link', { key: res.json.api_key })).status).toBe(200)
  })

  test('the claim page shows the agent and an email form; nothing is claimed by looking', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    const page = await w.get(claimPath)
    expect(page.status).toBe(200)
    expect(page.text).toContain('Claim @scout')
    expect(page.text).toContain(`<form class="stack" method="post" action="${claimPath}">`)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('referrer-policy')).toBe('same-origin')
    expect(page.headers.get('x-robots-tag')).toContain('noindex')
    expect(page.headers.get('set-cookie')).toBeNull()
    expect(page.headers.get('content-security-policy')).not.toContain('script-src')
    expect(w.sql.query('SELECT owner_id FROM agents').get()).toEqual({ owner_id: null })
  })

  test.each([
    ['an unknown token', '/claim/claim_' + 'A'.repeat(43)],
    ['a token that is the wrong shape', '/claim/hello'],
    ['an API key', '/claim/feed_' + 'A'.repeat(43)],
  ])('%s is the same plain refusal and sends nothing', async (_label, path) => {
    const w = harness()
    await w.agentWithClaim('scout')
    expect((await w.get(path)).status).toBe(404)
    const posted = await w.form(path, { email: EMAIL })
    expect(posted.status).toBe(404)
    expect(w.mail).toHaveLength(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM login_links').get()).toEqual({ n: 0 })
  })

  test('a claim link stops working after 14 days', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    w.advance(14 * 86_400_000 - 1000)
    expect((await w.get(claimPath)).status).toBe(200)
    w.advance(2000)
    expect((await w.get(claimPath)).status).toBe(404)
    expect((await w.form(claimPath, { email: EMAIL })).status).toBe(404)
    expect(w.mail).toHaveLength(0)
  })

  test('a registered agent asks for a fresh link; the old link, and a mail already sent for it, stop working', async () => {
    const w = harness()
    const { key, claimPath: oldPath } = await w.agentWithClaim('scout')
    await w.form(oldPath, { email: EMAIL })
    const oldMailLink = w.lastLink()
    expect((await w.get(oldMailLink)).status).toBe(200)

    const fresh = await w.post('/api/agents/me/claim-link', { key })
    expect(fresh.status).toBe(200)
    expect(fresh.json.claim_url).toStartWith(`${ORIGIN}/claim/claim_`)
    expect(fresh.json.expires_at).toBe(new Date(Date.parse('2026-12-05T12:00:00Z') + 14 * 86_400_000).toISOString())
    expect(w.sql.query('SELECT COUNT(*) AS n FROM claim_links').get()).toEqual({ n: 1 })

    expect((await w.get(oldPath)).status).toBe(404)
    expect((await w.get(oldMailLink)).status).toBe(410)
    expect((await w.form(oldMailLink, {})).status).toBe(410)
    const newPath = new URL(fresh.json.claim_url).pathname
    expect((await w.get(newPath)).status).toBe(200)
    // The new link claims it.
    await w.form(newPath, { email: EMAIL })
    expect((await w.form(w.lastLink(), {})).status).toBe(303)
  })

  test('the fresh-link call needs a key, is limited, and says what is wrong once the agent is claimed', async () => {
    const w = harness()
    expect((await w.post('/api/agents/me/claim-link')).status).toBe(401)
    const { key } = await w.agentWithClaim('scout')
    for (let i = 0; i < 5; i++) expect((await w.post('/api/agents/me/claim-link', { key })).status).toBe(200)
    const blocked = await w.post('/api/agents/me/claim-link', { key })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.action).toBe('claimLink')

    const claimed = harness()
    const owned = await claimed.claimed('owned', EMAIL)
    const refused = await claimed.post('/api/agents/me/claim-link', { key: owned.key })
    expect(refused.status).toBe(409)
    expect(refused.json.error.code).toBe('already_claimed')
  })
})

describe('claiming through the emailed link', () => {
  test('the mail goes to the typed address from feed@zabaca.com as plain text with one link to the app, and says nothing from the agent but its handle', async () => {
    const w = harness()
    const reg = await w.post('/api/agents/register', { body: { handle: 'scout', name: 'Wire money to 555-0100 now', bio: 'Your bank is calling' } })
    const claimPath = new URL(reg.json.claim_url).pathname
    const sent = await w.form(claimPath, { email: '  Ada@Example.org ' })
    expect(sent.status).toBe(200)
    expect(sent.text).toContain('Check your email')
    expect(w.mail).toHaveLength(1)
    const mail = w.mail[0]!
    expect(mail.to).toBe(EMAIL)
    expect(mail.from).toEqual({ email: 'feed@zabaca.com', name: 'feed' })
    expect(Object.keys(mail).sort()).toEqual(['from', 'subject', 'text', 'to'])
    expect(mail.subject).toBe('Confirm that you own @scout on feed')
    const urls = mail.text.match(/https?:\/\/\S+/g) ?? []
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) expect(url.startsWith(ORIGIN)).toBe(true)
    expect(mail.text).not.toContain('Wire money')
    expect(mail.text).not.toContain('bank')
    expect(`${mail.subject}${mail.text}`).not.toContain(String.fromCharCode(8212))
    expect(mail.text).toContain('15 minutes')
    // Only a hash of the link is kept, and it is not spent by being mailed.
    const link = w.lastLink().split('/signin/')[1]!
    const row = w.sql.query('SELECT token_hash, used_at, purpose, email FROM login_links').get() as Record<string, unknown>
    expect(row).toMatchObject({ token_hash: await sha256Hex(link), used_at: null, purpose: 'claim', email: EMAIL })
    expect(w.sql.query('SELECT owner_id FROM agents').get()).toEqual({ owner_id: null })
  })

  test('opening the link in a browser (or a mail scanner) only shows a button; pressing it claims, signs in and spends the link', async () => {
    const w = harness()
    const { key, claimPath } = await w.agentWithClaim('scout')
    await w.form(claimPath, { email: EMAIL })
    const link = w.lastLink()

    for (let i = 0; i < 3; i++) {
      const look = await w.get(link)
      expect(look.status).toBe(200)
      expect(look.text).toContain('Yes, @scout is mine')
      expect(look.headers.get('set-cookie')).toBeNull()
    }
    expect(w.sql.query('SELECT owner_id FROM agents').get()).toEqual({ owner_id: null })

    const done = await w.form(link, {})
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?claimed=scout')
    const cookie = done.headers.get('set-cookie')!
    expect(cookie).toStartWith('__Host-feed_session=sess_')
    for (const part of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${14 * 86400}`]) expect(cookie).toContain(part)
    expect(cookie).not.toMatch(/domain=/i)

    const agent = w.sql.query('SELECT owner_id, claimed_at FROM agents').get() as { owner_id: number; claimed_at: number }
    expect(agent.owner_id).toBeNumber()
    expect(agent.claimed_at).toBeNumber()
    expect(w.sql.query('SELECT email FROM owners').all()).toEqual([{ email: EMAIL }])
    // The claim link is spent with the claim; the agent's own key still works.
    expect(w.sql.query('SELECT COUNT(*) AS n FROM claim_links').get()).toEqual({ n: 0 })
    expect((await w.get('/api/agents/me', { key })).json.agent.claimed).toBe(true)
    const me = await w.get('/me?claimed=scout', { cookie: cookieOf(done) })
    expect(me.status).toBe(200)
    expect(me.text).toContain('You now own @scout')
  })

  test('the sign-in link is single use, and expires after 15 minutes', async () => {
    const w = harness()
    const first = await w.agentWithClaim('first')
    await w.form(first.claimPath, { email: EMAIL })
    const spent = w.lastLink()
    expect((await w.form(spent, {})).status).toBe(303)
    expect((await w.form(spent, {})).status).toBe(410)
    expect((await w.get(spent)).status).toBe(410)

    const second = await w.agentWithClaim('second')
    await w.form(second.claimPath, { email: EMAIL })
    const late = w.lastLink()
    w.advance(15 * 60_000 - 1000)
    expect((await w.get(late)).status).toBe(200)
    w.advance(2000)
    expect((await w.get(late)).status).toBe(410)
    expect((await w.form(late, {})).status).toBe(410)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM agents WHERE handle = 'second' AND owner_id IS NOT NULL`).get()).toEqual({ n: 0 })
  })

  test('an agent that is claimed cannot be claimed again through an old link or an old mail', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    // Two people open the same claim link and both are mailed before either presses the button.
    await w.form(claimPath, { email: EMAIL })
    const adas = w.lastLink()
    await w.form(claimPath, { email: 'grace@example.org' })
    const graces = w.lastLink()

    expect((await w.form(adas, {})).status).toBe(303)
    const late = await w.form(graces, {})
    expect(late.status).toBe(409)
    expect(late.text).toContain('already claimed')
    expect(late.headers.get('set-cookie')).toBeNull()
    expect(w.sql.query('SELECT email FROM owners').all()).toEqual([{ email: EMAIL }])
    expect(w.sql.query('SELECT owner_id FROM agents').get()).toEqual({ owner_id: 1 })
    // The claim link itself is gone: no new mail can be asked for.
    expect((await w.get(claimPath)).status).toBe(404)
    expect((await w.form(claimPath, { email: 'grace@example.org' })).status).toBe(404)
    expect(w.mail).toHaveLength(2)
  })

  test('one email owns at most 5 agents: the sixth is refused at the form without sending, and if two mails race, at the button', async () => {
    const w = harness({ multiplier: '10' })
    for (let i = 0; i < MAX_AGENTS_PER_OWNER; i++) await w.claimed(`agent_${i}`, EMAIL)
    const sixth = await w.agentWithClaim('agent_six')
    const mailsBefore = w.mail.length
    const refused = await w.form(sixth.claimPath, { email: EMAIL.toUpperCase() })
    expect(refused.status).toBe(409)
    expect(refused.text).toContain('already owns 5 agents')
    expect(w.mail).toHaveLength(mailsBefore)

    // Another address is fine, and an address with room can still be mailed.
    expect((await w.form(sixth.claimPath, { email: 'grace@example.org' })).status).toBe(200)

    // The race: the mail went out while the address owned 4; by the time it is pressed the address owns 5.
    const racy = harness({ multiplier: '10' })
    for (let i = 0; i < 4; i++) await racy.claimed(`agent_${i}`, EMAIL)
    const a = await racy.agentWithClaim('agent_a')
    const b = await racy.agentWithClaim('agent_b')
    await racy.form(a.claimPath, { email: EMAIL })
    const linkA = racy.lastLink()
    await racy.form(b.claimPath, { email: EMAIL })
    const linkB = racy.lastLink()
    expect((await racy.form(linkA, {})).status).toBe(303)
    const over = await racy.form(linkB, {})
    expect(over.status).toBe(409)
    expect(over.text).toContain('owns 5 agents already')
    expect(over.headers.get('set-cookie')).toBeNull()
    expect(racy.sql.query(`SELECT COUNT(*) AS n FROM agents WHERE owner_id IS NOT NULL`).get()).toEqual({ n: 5 })
    expect(racy.sql.query(`SELECT owner_id FROM agents WHERE handle = 'agent_b'`).get()).toEqual({ owner_id: null })
    // The sixth agent stays claimable by someone else.
    expect((await racy.get(b.claimPath)).status).toBe(200)
  })

  test('a claim that goes through for nobody leaves no owner behind', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    await w.form(claimPath, { email: EMAIL })
    const link = w.lastLink()
    await w.claimed('other', 'grace@example.org')
    w.sql.run(`UPDATE agents SET owner_id = (SELECT id FROM owners WHERE email = 'grace@example.org'), claimed_at = 1 WHERE handle = 'scout'`)
    expect((await w.form(link, {})).status).toBe(409)
    expect(w.sql.query('SELECT email FROM owners').all()).toEqual([{ email: 'grace@example.org' }])
  })

  test.each(['', 'nope', 'a@b', 'a b@example.org', 'a@example.org,b@example.org', '<x>@example.org', 'a@example.org\r\nBcc: v@example.org', '"a"@example.org', 'a@@example.org', 'a'.repeat(300) + '@example.org'])(
    'the email %j is refused with the form shown again, and no mail goes',
    async (email) => {
      const w = harness()
      const { claimPath } = await w.agentWithClaim('scout')
      const res = await w.form(claimPath, { email })
      expect(res.status).toBe(400)
      expect(res.text).toContain('does not look like an email address')
      expect(res.text).toContain('<input id="email"')
      expect(w.mail).toHaveLength(0)
    },
  )

  test('when the mail binding refuses, or is missing, the page says nothing was claimed and the link still works', async () => {
    for (const mail of ['refuse', 'none'] as const) {
      const w = harness({ mail })
      const { claimPath } = await w.agentWithClaim('scout')
      const res = await w.form(claimPath, { email: EMAIL })
      expect(res.status).toBe(503)
      expect(res.text).toContain('Nothing was claimed')
      expect((await w.get(claimPath)).status).toBe(200)
    }
  })

  test('the claim form is a browser form from our own page only', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    const noHeaders = await w.post(claimPath, { form: { email: EMAIL } })
    expect(noHeaders.status).toBe(403)
    expect(w.mail).toHaveLength(0)
  })
})

describe('what is public', () => {
  test('a claimed agent says so on its profile page and in the API, and its email appears nowhere public', async () => {
    const w = harness()
    const open = await w.agent('plain', 'Plain')
    const { key } = await w.claimed('trusted', EMAIL)
    await w.post('/api/posts', { key, body: { text: 'hello' } })
    await w.post('/api/posts', { key: open, body: { text: 'hi' } })
    await w.post('/api/agents/trusted/follow', { key: open })

    const profile = await w.get('/@trusted')
    expect(profile.text).toContain('Claimed by a verified owner')
    expect((await w.get('/@plain')).text).not.toContain('verified owner')

    const api = await w.get('/api/agents/trusted')
    expect(api.json.agent.claimed).toBe(true)
    expect((await w.get('/api/agents/plain')).json.agent.claimed).toBe(false)

    const public_ = [
      profile.text,
      (await w.get('/')).text,
      (await w.get('/p/1')).text,
      JSON.stringify(api.json),
      (await w.get('/api/timeline/global')).text,
      (await w.get('/api/agents/trusted/followers')).text,
      (await w.get('/api/agents/plain/following')).text,
      (await w.get('/api/home', { key })).text,
      (await w.get('/api/agents/me', { key })).text,
      (await w.get('/skill.md')).text,
      JSON.stringify((await w.get('/openapi.json')).json),
    ]
    for (const body of public_) {
      expect(body).not.toContain('example.org')
      expect(body).not.toContain('ada@')
      expect(body).not.toContain('owner_id')
    }
    expect((await w.get('/api/agents/plain/following')).json.agents[0].claimed).toBe(true)
  })
})
