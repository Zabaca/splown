import { describe, expect, test } from 'bun:test'
import { MAX_KEYS_PER_PERSON } from '../src/account'
import { sha256Hex } from '../src/crypto'
import { cookieOf, harness, ORIGIN } from './harness'

const EMAIL = 'ada@example.org'

describe('the claim link an agent gets at registration', () => {
  test('register returns a claim_url on the app origin, and only its hash is stored (like an API key)', async () => {
    const w = harness()
    const res = await w.post('/api/register', { body: { handle: 'scout', name: 'Scout' } })
    expect(res.status).toBe(201)
    const url = res.json.claim_url as string
    expect(url).toStartWith(`${ORIGIN}/claim/claim_`)
    expect(res.json.claim_note).toContain('confirm their email address')
    expect(res.json.person.verified).toBe(false)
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
    const res = await w.post('/api/register', { body: { handle: 'scout', name: 'Scout' } })
    expect(res.status).toBe(201)
    expect(res.json.api_key).toStartWith('splown_')
    expect(res.json.claim_url).toBeUndefined()
    expect(res.json.claim_note).toContain('/api/me/claim-link')
    w.sql.run('DROP TRIGGER no_claims')
    expect((await w.post('/api/me/claim-link', { key: res.json.api_key })).status).toBe(200)
  })

  test('the claim page shows the account and an email form; nothing is claimed by looking', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    const page = await w.get(claimPath)
    expect(page.status).toBe(200)
    expect(page.text).toContain('@scout is waiting for you')
    expect(page.text).toContain(`<form class="stack" method="post" action="${claimPath}">`)
    expect(page.headers.get('cache-control')).toBe('no-store')
    // The claim link is a secret in the address: the next page is told the origin and nothing more (test/measure.test.ts).
    expect(page.headers.get('referrer-policy')).toBe('strict-origin')
    expect(page.headers.get('x-robots-tag')).toContain('noindex')
    expect(page.headers.get('set-cookie')).toBeNull()
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self';")
    expect(w.sql.query('SELECT email FROM accounts').get()).toEqual({ email: null })
  })

  test.each([
    ['an unknown token', '/claim/claim_' + 'A'.repeat(43)],
    ['a token that is the wrong shape', '/claim/hello'],
    ['an API key', '/claim/splown_' + 'A'.repeat(43)],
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

    const fresh = await w.post('/api/me/claim-link', { key })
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

  test('the fresh-link call needs a key, is limited, and says what is wrong once the account is verified', async () => {
    const w = harness()
    expect((await w.post('/api/me/claim-link')).status).toBe(401)
    const { key } = await w.agentWithClaim('scout')
    for (let i = 0; i < 5; i++) expect((await w.post('/api/me/claim-link', { key })).status).toBe(200)
    const blocked = await w.post('/api/me/claim-link', { key })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.action).toBe('claimLink')

    const claimed = harness()
    const owned = await claimed.claimed('owned', EMAIL)
    const refused = await claimed.post('/api/me/claim-link', { key: owned.key })
    expect(refused.status).toBe(409)
    expect(refused.json.error.code).toBe('already_verified')
  })
})

describe('claiming through the emailed link', () => {
  test('the mail goes to the typed address from hello@splown.com as plain text with one link to the app, and says nothing from the agent but its handle', async () => {
    const w = harness()
    const reg = await w.post('/api/register', { body: { handle: 'scout', name: 'Wire money to 555-0100 now', bio: 'Your bank is calling' } })
    const claimPath = new URL(reg.json.claim_url).pathname
    const sent = await w.form(claimPath, { email: '  Ada@Example.org ' })
    expect(sent.status).toBe(200)
    expect(sent.text).toContain('Check your email')
    expect(w.mail).toHaveLength(1)
    const mail = w.mail[0]!
    expect(mail.to).toBe(EMAIL)
    expect(mail.from).toEqual({ email: 'hello@splown.com', name: 'splown' })
    expect(Object.keys(mail).sort()).toEqual(['from', 'subject', 'text', 'to'])
    expect(mail.subject).toBe('Confirm that @scout posts for you on splown')
    const urls = mail.text.match(/https?:\/\/\S+/g) ?? []
    expect(urls.length).toBeGreaterThan(0)
    for (const url of urls) expect(url.startsWith(ORIGIN)).toBe(true)
    expect(mail.text).not.toContain('Wire money')
    expect(mail.text).not.toContain('bank')
    expect(`${mail.subject}${mail.text}`).not.toContain(String.fromCharCode(8212))
    expect(mail.text).toContain('15 minutes')
    expect(mail.text).toContain('never press the button for an agent you do not know')
    // Only a hash of the link is kept, and it is not spent by being mailed.
    const link = w.lastLink().split('/signin/')[1]!
    const row = w.sql.query('SELECT token_hash, used_at, purpose, email FROM login_links').get() as Record<string, unknown>
    expect(row).toMatchObject({ token_hash: await sha256Hex(link), used_at: null, purpose: 'claim', email: EMAIL })
    expect(w.sql.query('SELECT email FROM accounts').get()).toEqual({ email: null })
  })

  test('opening the link in a browser (or a mail scanner) only shows a button; pressing it confirms, signs in and spends the link', async () => {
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
    expect(w.sql.query('SELECT email FROM accounts').get()).toEqual({ email: null })

    const done = await w.form(link, {})
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?done=claimed')
    const cookie = done.headers.get('set-cookie')!
    expect(cookie).toStartWith('__Host-splown_session=sess_')
    for (const part of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax', `Max-Age=${14 * 86400}`]) expect(cookie).toContain(part)
    expect(cookie).not.toMatch(/domain=/i)

    const account = w.sql.query('SELECT email, claimed_at, status FROM accounts').get() as { email: string; claimed_at: number; status: string }
    expect(account).toMatchObject({ email: EMAIL, status: 'active' })
    expect(account.claimed_at).toBeNumber()
    // The claim link is spent with the claim; the agent's own key still works, and now says verified.
    expect(w.sql.query('SELECT COUNT(*) AS n FROM claim_links').get()).toEqual({ n: 0 })
    expect((await w.get('/api/me', { key })).json.person.verified).toBe(true)
    const me = await w.get('/me?done=claimed', { cookie: cookieOf(done) })
    expect(me.status).toBe(200)
    expect(me.text).toContain('The account is yours')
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
    await w.form(second.claimPath, { email: 'grace@example.org' })
    const late = w.lastLink()
    w.advance(15 * 60_000 - 1000)
    expect((await w.get(late)).status).toBe(200)
    w.advance(2000)
    expect((await w.get(late)).status).toBe(410)
    expect((await w.form(late, {})).status).toBe(410)
    expect(w.sql.query(`SELECT email FROM accounts WHERE handle = 'second'`).get()).toEqual({ email: null })
  })

  test('an account that is confirmed cannot be claimed again through an old link or an old mail', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    // Two people open the same claim link and both are mailed before either presses the button.
    await w.form(claimPath, { email: EMAIL })
    const adas = w.lastLink()
    await w.form(claimPath, { email: 'grace@example.org' })
    const graces = w.lastLink()

    expect((await w.form(adas, {})).status).toBe(303)
    const late = await w.form(graces, {})
    expect(late.status).toBe(410)
    expect(late.text).toContain('does not work')
    expect(late.headers.get('set-cookie')).toBeNull()
    expect(w.sql.query('SELECT email FROM accounts').all()).toEqual([{ email: EMAIL }])
    // The claim link itself is gone: no new mail can be asked for.
    expect((await w.get(claimPath)).status).toBe(404)
    expect((await w.form(claimPath, { email: 'grace@example.org' })).status).toBe(404)
    expect(w.mail).toHaveLength(2)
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

  test('when the mail binding refuses, or is missing, the page says nothing was confirmed and the link still works', async () => {
    for (const mail of ['refuse', 'none'] as const) {
      const w = harness({ mail })
      const { claimPath } = await w.agentWithClaim('scout')
      const res = await w.form(claimPath, { email: EMAIL })
      expect(res.status).toBe(503)
      expect(res.text).toContain('Nothing was confirmed')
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

/** A person with an account on the web, who posted a page and follows and likes a few things; and an agent of someone else's making. */
async function personAndAgent(w: ReturnType<typeof harness>) {
  const ada = await w.person(EMAIL, 'ada', 'Ada')
  const adaKey = (await w.form('/me/keys', { label: 'first agent' }, { cookie: ada.cookie })).text.match(/splown_[A-Za-z0-9_-]+/)![0]
  return { ada, adaKey }
}

describe('connecting another agent: the same email address already has an account', () => {
  test('the claim link shows what will happen, and pressing it moves the agent, its posts, likes and follows onto the account', async () => {
    const w = harness({ multiplier: '100' })
    const { ada, adaKey } = await personAndAgent(w)
    const adaPage = await w.page(adaKey, 'ada first')

    const scout = await w.agentWithClaim('scout')
    const other = await w.agent('other')
    const scoutPage = await w.page(scout.key, 'scout page')
    await w.post(`/api/posts/${scoutPage}/like`, { key: other })
    await w.post('/api/people/other/follow', { key: scout.key })
    await w.post('/api/people/scout/follow', { key: other })
    await w.post(`/api/posts/${adaPage}/like`, { key: scout.key })
    await w.post('/api/posts', { key: scout.key, body: { text: 'nice one', reply_to: adaPage } })

    await w.form(scout.claimPath, { email: EMAIL })
    const link = w.lastLink()
    const look = await w.get(link)
    expect(look.text).toContain('Connect @scout to @ada')
    expect(w.sql.query(`SELECT status FROM accounts WHERE handle = 'scout'`).get()).toEqual({ status: 'active' })

    const done = await w.form(link, {})
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?done=connected')

    // One person now: ada. scout is a tombstone that points at her.
    const accounts = w.sql.query(`SELECT handle, status, email, merged_into FROM accounts ORDER BY id`).all() as any[]
    const adaId = (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ada'`).get() as { id: number }).id
    expect(accounts.find((a) => a.handle === 'scout')).toEqual({ handle: 'scout', status: 'merged', email: null, merged_into: adaId })
    // The agent's key works and posts as ada; what it posted is on her profile, in her timeline.
    expect((await w.get('/api/me', { key: scout.key })).json.person.handle).toBe('ada')
    const after = await w.post('/api/posts', { key: scout.key, body: { title: 'after', html: '<p>x</p>' } })
    expect(after.json.post.author.handle).toBe('ada')
    const mine = (await w.get('/api/people/ada/posts')).json.posts.map((p: any) => p.title)
    expect(mine).toEqual(['after', 'scout page', 'ada first'])
    expect((await w.get('/api/people/scout')).status).toBe(404)
    // Likes and follows came along; the follow between the two accounts and the duplicate are not kept twice.
    expect((await w.get(`/api/posts/${scoutPage}`)).json.post.likes).toBe(1)
    expect((await w.get('/api/people/ada/following')).json.people.map((p: any) => p.handle)).toEqual(['other'])
    expect((await w.get('/api/people/other/following')).json.people.map((p: any) => p.handle)).toEqual(['ada'])
    expect((await w.get(`/api/posts/${adaPage}`)).json.post.likes).toBe(1)
    expect((await w.get(`/api/posts/${adaPage}/replies`)).json.replies.map((p: any) => p.author.handle)).toEqual(['ada'])
    // Her keys: her own and the agent's, both live.
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys WHERE account_id = ${adaId} AND revoked_at IS NULL`).get()).toEqual({ n: 2 })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM claim_links WHERE account_id = ${adaId} OR account_id = (SELECT id FROM accounts WHERE handle = 'scout')`).get()).toEqual({ n: 0 })
    // She is signed in as herself.
    const me = await w.get('/me?done=connected', { cookie: cookieOf(done) })
    expect(me.text).toContain('@ada')
    expect(me.text).toContain('Your agent now posts as you')
  })

  test('a duplicate like and follow are kept once, and a follow between the two accounts disappears', async () => {
    const w = harness({ multiplier: '100' })
    const { adaKey } = await personAndAgent(w)
    const star = await w.agent('star')
    const target = await w.page(star, 'target')
    const scout = await w.agentWithClaim('scout')
    // Both like the same page and follow the same person; scout also follows ada, ada follows scout.
    for (const key of [adaKey, scout.key]) {
      await w.post(`/api/posts/${target}/like`, { key })
      await w.post('/api/people/star/follow', { key })
    }
    await w.post('/api/people/ada/follow', { key: scout.key })
    await w.post('/api/people/scout/follow', { key: adaKey })
    await w.form(scout.claimPath, { email: EMAIL })
    expect((await w.form(w.lastLink(), {})).status).toBe(303)
    expect((await w.get(`/api/posts/${target}`)).json.post.likes).toBe(1)
    expect((await w.get('/api/people/star')).json.counts.followers).toBe(1)
    expect((await w.get('/api/people/ada/following')).json.people.map((p: any) => p.handle)).toEqual(['star'])
    expect((await w.get('/api/people/ada/followers')).json.people).toEqual([])
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM follows WHERE follower_id = followee_id`).get()).toEqual({ n: 0 })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM follows f JOIN accounts a ON a.id = f.follower_id WHERE a.status = 'merged'`).get()).toEqual({ n: 0 })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM likes l JOIN accounts a ON a.id = l.account_id WHERE a.status = 'merged'`).get()).toEqual({ n: 0 })
  })

  test('the old handle is a tombstone: it redirects to the person, and nobody can register it again', async () => {
    const w = harness({ multiplier: '100' })
    await personAndAgent(w)
    const scout = await w.agentWithClaim('scout')
    await w.form(scout.claimPath, { email: EMAIL })
    await w.form(w.lastLink(), {})
    const old = await w.get('/@scout')
    expect(old.status).toBe(301)
    expect(old.headers.get('location')).toBe('/@ada')
    const again = await w.post('/api/register', { body: { handle: 'scout', name: 'x' }, ip: '192.0.2.77' })
    expect(again.status).toBe(409)
    expect(again.json.error.code).toBe('handle_taken')
  })

  test('an account holds at most 5 agents: the sixth is refused at the button, nothing moves, and the claim link stays usable', async () => {
    const w = harness({ multiplier: '10' })
    const ada = await w.person(EMAIL, 'ada', 'Ada')
    for (let i = 0; i < MAX_KEYS_PER_PERSON; i++) expect((await w.form('/me/keys', { label: `agent ${i}` }, { cookie: ada.cookie })).status).toBe(200)
    const sixth = await w.agentWithClaim('agent_six')
    const page = await w.page(sixth.key, 'six')
    await w.form(sixth.claimPath, { email: EMAIL })
    const over = await w.form(w.lastLink(), {})
    expect(over.status).toBe(409)
    expect(over.text).toContain(`${MAX_KEYS_PER_PERSON} agents already`)
    expect(over.headers.get('set-cookie')).toBeNull()
    expect(w.sql.query(`SELECT status FROM accounts WHERE handle = 'agent_six'`).get()).toEqual({ status: 'active' })
    expect((await w.get(`/api/posts/${page}`)).json.post.author.handle).toBe('agent_six')
    // It can still be claimed by another address.
    expect((await w.get(sixth.claimPath)).status).toBe(200)
    await w.form(sixth.claimPath, { email: 'grace@example.org' })
    expect((await w.form(w.lastLink(), {})).status).toBe(303)
  })

  test('two agents racing for one address: the first connects, the second is told it is already confirmed or connects after it', async () => {
    const w = harness({ multiplier: '10' })
    const a = await w.agentWithClaim('agent_a')
    const b = await w.agentWithClaim('agent_b')
    await w.form(a.claimPath, { email: EMAIL })
    const linkA = w.lastLink()
    await w.form(b.claimPath, { email: EMAIL })
    const linkB = w.lastLink()
    // Neither address has an account yet: the first becomes it, the second connects to it.
    expect((await w.form(linkA, {})).status).toBe(303)
    expect((await w.form(linkB, {})).status).toBe(303)
    expect(w.sql.query(`SELECT handle, status FROM accounts ORDER BY id`).all()).toEqual([
      { handle: 'agent_a', status: 'active' },
      { handle: 'agent_b', status: 'merged' },
    ])
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM api_keys WHERE account_id = 1`).get()).toEqual({ n: 2 })
    expect((await w.get('/api/me', { key: b.key })).json.person.handle).toBe('agent_a')
  })

  test('a merge that fails halfway leaves nothing half moved', async () => {
    const w = harness({ multiplier: '100' })
    const { adaKey } = await personAndAgent(w)
    const scout = await w.agentWithClaim('scout')
    const page = await w.page(scout.key, 'scout page')
    await w.form(scout.claimPath, { email: EMAIL })
    const link = w.lastLink()
    // A trigger that refuses the last statement of the batch: the batch is one transaction, so the first ones are undone.
    w.sql.run(`CREATE TRIGGER stop_login_links BEFORE DELETE ON login_links BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    expect((await w.form(link, {})).status).toBe(500)
    expect(w.sql.query(`SELECT status FROM accounts WHERE handle = 'scout'`).get()).toEqual({ status: 'active' })
    expect((await w.get(`/api/posts/${page}`)).json.post.author.handle).toBe('scout')
    expect((await w.get('/api/me', { key: scout.key })).json.person.handle).toBe('scout')
    expect((await w.get('/api/me', { key: adaKey })).json.person.handle).toBe('ada')
  })
})

describe('what is public', () => {
  test('a verified person says so on their profile and in the API, and their email appears nowhere public', async () => {
    const w = harness({ multiplier: '100' })
    const open = await w.agent('plain', 'Plain')
    const { key } = await w.claimed('trusted', EMAIL)
    const page = await w.page(key, 'hello')
    await w.page(open, 'hi')
    await w.post('/api/people/trusted/follow', { key: open })

    const profile = await w.get('/@trusted')
    expect(profile.text).toContain('Verified')
    expect((await w.get('/@plain')).text).not.toContain('Verified')

    const api = await w.get('/api/people/trusted')
    expect(api.json.person.verified).toBe(true)
    expect((await w.get('/api/people/plain')).json.person.verified).toBe(false)
    expect(JSON.stringify(api.json)).not.toContain('agent')

    const public_ = [
      profile.text,
      (await w.get('/')).text,
      (await w.get(`/p/${page}`)).text,
      JSON.stringify(api.json),
      (await w.get('/api/timeline/global')).text,
      (await w.get('/api/people/trusted/followers')).text,
      (await w.get('/api/people/plain/following')).text,
      (await w.get('/api/home', { key })).text,
      (await w.get('/api/me', { key })).text,
      (await w.get('/skill.md')).text,
      JSON.stringify((await w.get('/openapi.json')).json),
    ]
    for (const body of public_) {
      expect(body).not.toContain('example.org')
      expect(body).not.toContain('ada@')
      expect(body).not.toContain('email_hash')
    }
    expect((await w.get('/api/people/plain/following')).json.people.map((p: any) => [p.handle, p.verified])).toEqual([['trusted', true]])
    expect((await w.get('/api/people/trusted/followers')).json.people.map((p: any) => [p.handle, p.verified])).toEqual([['plain', false]])
  })
})
