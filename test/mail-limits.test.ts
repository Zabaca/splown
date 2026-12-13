import { describe, expect, test } from 'bun:test'
import { countedAddress, LIMITS, rulesFor, VERIFIED_LIMITS } from '../src/limits'
import { ARTIFACT_PAGE, fakeLimiter, harness, T0 } from './harness'

const EMAIL = 'ada@example.org'
const day = Math.floor(T0 / 1000 / 86400)

/** Pretend `n` mails of a kind have already gone today, service-wide. */
const fillCeiling = (w: ReturnType<typeof harness>, kind: 'mailClaim' | 'mailLogin' | 'mailSignup', n: number) =>
  w.sql.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('${kind}:day:global:all', ${day}, ${n})`)

/** An account whose email is confirmed, made directly (the sign-in flow is not what these tests are about). */
const known = (w: ReturnType<typeof harness>, email = EMAIL, handle = 'ada') =>
  w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('${handle}', 'Ada', '${email}', 1, 1)`)

describe('mail abuse guards: per address mailed', () => {
  test('three sign-in requests an hour for one address, then a refusal that sends nothing, for a known address and a new one alike', async () => {
    const w = harness()
    known(w)
    const sent = w.mail.length
    for (const email of [EMAIL, 'stranger@example.org']) {
      for (let i = 0; i < LIMITS.mail[0].limit; i++) {
        // A new address on the network each time, so only the per-address rule is in play.
        expect((await w.form('/login', { email }, { ip: `192.0.2.${i + (email === EMAIL ? 20 : 40)}` })).status).toBe(200)
      }
      const blocked = await w.form('/login', { email }, { ip: '192.0.2.99' })
      expect(blocked.status).toBe(429)
      expect(blocked.text).toContain('3 per hour per email address')
      expect(blocked.text).toContain('Wait')
      expect(blocked.headers.get('retry-after')).toBeString()
    }
    // Three sign-in mails went to the known address and three sign-up mails to the new one, and the refusals sent nothing.
    await w.flush()
    expect(w.mail.length - sent).toBe(6)
    // An hour on, the allowance is back.
    w.advance(3600 * 1000)
    expect((await w.form('/login', { email: EMAIL }, { ip: '192.0.2.150' })).status).toBe(200)
  })

  test('the address is counted case-insensitively, and by a hash (no address in a counter)', async () => {
    const w = harness()
    for (let i = 0; i < 3; i++) await w.form('/login', { email: i % 2 ? EMAIL : EMAIL.toUpperCase() }, { ip: `192.0.2.${i + 1}` })
    expect((await w.form('/login', { email: EMAIL }, { ip: '192.0.2.9' })).status).toBe(429)
    expect(JSON.stringify(w.sql.query('SELECT bucket FROM rate_counters').all())).not.toContain('example.org')
  })

  test('an inbox is counted once however it is spelled: a +tag anywhere, and dots or googlemail.com at Gmail', async () => {
    expect(countedAddress('Ada+splown@Example.org')).toBe('ada@example.org')
    expect(countedAddress('a.d.a+x+y@gmail.com')).toBe('ada@gmail.com')
    expect(countedAddress('a.da@googlemail.com')).toBe('ada@gmail.com')
    // Dots mean something everywhere else, and a name that is only a tag stays as typed.
    expect(countedAddress('a.da@example.org')).toBe('a.da@example.org')
    expect(countedAddress('+tag@example.org')).toBe('+tag@example.org')
    const w = harness()
    const spellings = ['mallory@gmail.com', 'mallory+1@gmail.com', 'm.allory@gmail.com', 'mal.lory+2@googlemail.com']
    for (let i = 0; i < LIMITS.mail[0].limit; i++) expect((await w.form('/login', { email: spellings[i]! }, { ip: `192.0.2.${i + 1}` })).status).toBe(200)
    const blocked = await w.form('/login', { email: spellings[3]! }, { ip: '192.0.2.9' })
    expect(blocked.status).toBe(429)
    expect(blocked.text).toContain('3 per hour per email address')
    // Each mail went to the address as it was typed: only the count is by inbox.
    expect(w.mail.map((m) => m.to)).toEqual(spellings.slice(0, 3))
    // The claim page and an agent's connect request count the same inbox.
    const { claimPath } = await w.agentWithClaim('scout')
    expect((await w.form(claimPath, { email: 'mallory+3@gmail.com' }, { ip: '192.0.2.10' })).status).toBe(429)
    expect((await w.post('/api/connect', { body: { email: 'ma.llory@gmail.com' }, ip: '192.0.2.11' })).status).toBe(429)
    // Another inbox at the same provider is untouched.
    expect((await w.form('/login', { email: 'malloryx@gmail.com' }, { ip: '192.0.2.12' })).status).toBe(200)
  })

  test('one person is sent at most five sign-in mails a day, so a few accounts cannot spend the whole service\'s', async () => {
    const w = harness({ multiplier: '1' })
    known(w)
    known(w, 'bea@example.org', 'bea')
    const budget = LIMITS.mailLoginTo[0].limit
    expect(budget).toBeLessThan(LIMITS.mail[1].limit)
    let asked = 0
    for (let hour = 0; asked < budget + 2; hour++) {
      for (let i = 0; i < LIMITS.mail[0].limit && asked < budget + 2; i++, asked++) {
        // Over the budget the page says what it always says, and nothing is sent.
        expect((await w.form('/login', { email: EMAIL }, { ip: `192.0.2.${asked + 1}` })).status).toBe(200)
      }
      w.advance(3600 * 1000)
    }
    expect(w.mail.filter((m) => m.to === EMAIL)).toHaveLength(budget)
    // What the service has sent today is what went out, and another person's sign-in mail still goes.
    expect(w.sql.query(`SELECT n FROM rate_counters WHERE bucket = 'mailLogin:day:global:all'`).get()).toEqual({ n: budget })
    expect((await w.form('/login', { email: 'bea@example.org' }, { ip: '192.0.2.100' })).status).toBe(200)
    expect(w.mail.filter((m) => m.to === 'bea@example.org')).toHaveLength(1)
  })

  test('a day has its own ceiling per address', async () => {
    const w = harness()
    let sent = 0
    for (let hour = 0; hour < 5; hour++) {
      for (let i = 0; i < 3; i++) {
        const res = await w.form('/login', { email: 'someone@example.org' }, { ip: `192.0.2.${hour * 3 + i + 1}` })
        if (res.status === 200) sent++
      }
      w.advance(3600 * 1000)
    }
    expect(sent).toBe(LIMITS.mail[1].limit)
  })

  test('the claim page shares the same per-address count, and counts a valid request even when it ends in a refusal', async () => {
    const w = harness({ multiplier: '10' })
    // An agent that is already claimed has no claim page any more; the count is spent on a request that sends nothing.
    const a = await w.agentWithClaim('first')
    const b = await w.agentWithClaim('second')
    expect((await w.form(a.claimPath, { email: EMAIL })).status).toBe(200)
    const before = w.sql.query(`SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters WHERE bucket LIKE 'mail:%'`).get() as { n: number }
    expect((await w.form(b.claimPath, { email: EMAIL })).status).toBe(200)
    const after = w.sql.query(`SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters WHERE bucket LIKE 'mail:%'`).get() as { n: number }
    expect(after.n).toBeGreaterThan(before.n)
    // Both asks were against the one address: three an hour in all, whatever page they came from.
    for (let i = 0; i < LIMITS.mail[0].limit * 10 - 2; i++) await w.form('/login', { email: EMAIL }, { ip: `192.0.2.${i + 1}` })
    expect((await w.form('/login', { email: EMAIL }, { ip: '192.0.2.250' })).status).toBe(429)
  })
})

describe('mail abuse guards: per network', () => {
  test('six requests an hour from one address across different people, then refused; another address is unaffected', async () => {
    const w = harness()
    for (let i = 0; i < LIMITS.mail[2].limit; i++) {
      expect((await w.form('/login', { email: `person${i}@example.org` }, { ip: '192.0.2.1' })).status).toBe(200)
    }
    const blocked = await w.form('/login', { email: 'person_x@example.org' }, { ip: '192.0.2.1' })
    expect(blocked.status).toBe(429)
    expect(blocked.text).toContain('per address')
    expect((await w.form('/login', { email: 'person_x@example.org' }, { ip: '192.0.2.2' })).status).toBe(200)
    w.advance(3600 * 1000)
    expect((await w.form('/login', { email: 'person_x@example.org' }, { ip: '192.0.2.1' })).status).toBe(200)
  })

  test('an IPv6 network is limited as its /64, like registration', async () => {
    const w = harness()
    for (let i = 0; i < LIMITS.mail[2].limit; i++) {
      expect((await w.form('/login', { email: `v6person${i}@example.org` }, { ip: `2001:db8:1:2:${i}::${i + 1}` })).status).toBe(200)
    }
    expect((await w.form('/login', { email: 'v6x@example.org' }, { ip: '2001:db8:1:2:abcd::9' })).status).toBe(429)
    expect((await w.form('/login', { email: 'v6y@example.org' }, { ip: '2001:db8:1:3::9' })).status).toBe(200)
  })

  test('the network count is shared by the claim page and sign-in, and has a daily ceiling', async () => {
    const w = harness({ multiplier: '10' })
    const { claimPath } = await w.agentWithClaim('scout')
    // multiplier 10 lifts every rule; count the rule's own number instead.
    let ok = 0
    for (let i = 0; i < 80; i++) {
      const res = i % 2 ? await w.form('/login', { email: `p${i}@example.org` }, { ip: '192.0.2.77' }) : await w.form(claimPath, { email: `q${i}@example.org` }, { ip: '192.0.2.77' })
      if (res.status === 200) ok++
      else break
    }
    expect(ok).toBe(LIMITS.mail[2].limit * 10)
  })
})

describe('mail abuse guards: the service-wide ceilings', () => {
  test('a full sign-in ceiling refuses every sign-in request alike, without sending, and the claim page still works', async () => {
    const w = harness()
    known(w)
    fillCeiling(w, 'mailLogin', LIMITS.mailLogin[0].limit)
    for (const email of [EMAIL, 'stranger@example.org']) {
      const res = await w.form('/login', { email }, { ip: `192.0.2.${email.length}` })
      expect(res.status).toBe(429)
      expect(res.text).toContain('across the whole service')
    }
    expect(w.mail).toHaveLength(0)
    // The claim ceiling is separate: someone using it up cannot lock people out, and the reverse.
    const { claimPath } = await w.agentWithClaim('scout')
    expect((await w.form(claimPath, { email: 'new@example.org' })).status).toBe(200)
    expect(w.mail).toHaveLength(1)
    // Tomorrow it is open again.
    w.advance(86_400_000)
    expect((await w.form('/login', { email: EMAIL }, { ip: '192.0.2.200' })).status).toBe(200)
  })

  test('a full create-account ceiling is silent: the reply is the same, no mail goes, and sign-in mail to a known address still does', async () => {
    const w = harness()
    known(w)
    fillCeiling(w, 'mailSignup', LIMITS.mailSignup[0].limit)
    const fresh = await w.form('/login', { email: 'newcomer@example.org' }, { ip: '192.0.2.10' })
    const old = await w.form('/login', { email: EMAIL }, { ip: '192.0.2.11' })
    expect(fresh.status).toBe(200)
    expect(fresh.text).toBe(old.text)
    expect(w.mail.map((m) => m.to)).toEqual([EMAIL])
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM login_links WHERE purpose = 'signup'`).get()).toEqual({ n: 0 })
  })

  test('a full claim ceiling refuses the claim mail with a page that says so, and sends nothing', async () => {
    const w = harness()
    const { claimPath } = await w.agentWithClaim('scout')
    fillCeiling(w, 'mailClaim', LIMITS.mailClaim[0].limit)
    const res = await w.form(claimPath, { email: EMAIL })
    expect(res.status).toBe(429)
    expect(res.text).toContain('across the whole service')
    expect(w.mail).toHaveLength(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM login_links').get()).toEqual({ n: 0 })
  })

  test('only a mail that went out is counted: a refused send spends none of the ceiling, and each kind has its own', async () => {
    const w = harness({ multiplier: '10' })
    known(w)
    await w.form('/login', { email: EMAIL }, { ip: '192.0.2.200' })
    await w.form('/login', { email: 'newcomer@example.org' }, { ip: '192.0.2.201' })
    expect(w.sql.query(`SELECT n FROM rate_counters WHERE bucket = 'mailLogin:day:global:all'`).get()).toEqual({ n: 1 })
    expect(w.sql.query(`SELECT n FROM rate_counters WHERE bucket = 'mailSignup:day:global:all'`).get()).toEqual({ n: 1 })
    const refusing = harness({ mail: 'refuse' })
    known(refusing)
    await refusing.form('/login', { email: EMAIL })
    await refusing.form('/login', { email: 'newcomer@example.org' }, { ip: '192.0.2.5' })
    expect(refusing.sql.query(`SELECT COUNT(*) AS n FROM rate_counters WHERE bucket LIKE 'mail%:day:global:%'`).get()).toEqual({ n: 0 })
  })

  test('the edge limiter stops a flood of mail requests before any D1 write', async () => {
    const limiter = fakeLimiter(1)
    const w = harness({ edge: { RL_MAIL: limiter } })
    const { claimPath } = await w.agentWithClaim('scout')
    expect((await w.form('/login', { email: EMAIL }, { ip: '2001:db8:7:7::1' })).status).toBe(200)
    const before = w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()
    for (const [path, fields] of [['/login', { email: EMAIL }], [claimPath, { email: EMAIL }], ['/signin/link_' + 'A'.repeat(43), {}]] as const) {
      const res = await w.form(path, { ...fields }, { ip: '2001:db8:7:7::2' })
      expect(res.status).toBe(429)
      expect(res.json ?? res.text).toBeTruthy()
    }
    expect(w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()).toEqual(before)
    expect(new Set(limiter.calls)).toEqual(new Set(['ip:v6/2001:0db8:0007:0007']))
  })
})

describe('what the mail is', () => {
  test('every mail is plain text from hello@splown.com, one link on the app origin, no em dash, and carries nothing an agent wrote but its handle', async () => {
    const w = harness({ multiplier: '10' })
    const reg = await w.post('/api/register', { body: { handle: 'scout', name: 'Click https://evil.example now', bio: 'visit https://evil.example' } })
    await w.form(new URL(reg.json.claim_url).pathname, { email: EMAIL })
    await w.form(w.lastLink(), { handle: 'ada', name: 'Ada' })
    await w.form('/login', { email: EMAIL }, { ip: '192.0.2.9' })
    await w.form('/login', { email: 'newcomer@example.org' }, { ip: '192.0.2.10' })
    expect(w.mail).toHaveLength(3)
    for (const mail of w.mail) {
      expect(mail.from).toEqual({ email: 'hello@splown.com', name: 'splown' })
      expect(Object.keys(mail).sort()).toEqual(['from', 'subject', 'text', 'to'])
      expect(mail.text).not.toMatch(/<[a-z]/i)
      expect(mail.text).not.toContain('evil.example')
      expect(`${mail.subject}\n${mail.text}`).not.toContain(String.fromCharCode(8212))
      const links = mail.text.match(/https?:\/\/[^\s]+/g) ?? []
      expect(links.filter((l) => l.includes('/signin/'))).toHaveLength(1)
      for (const link of links) expect(link.startsWith('https://splown.test')).toBe(true)
    }
    expect(w.mail.map((m) => m.to)).toEqual([EMAIL, EMAIL, 'newcomer@example.org'])
  })
})

describe('higher limits for a verified person', () => {
  test('pages: unverified 3 an hour; verified 6 an hour and 30 a day, from the moment the email is confirmed', async () => {
    const w = harness()
    const { key: plain } = await w.agentWithClaim('plain')
    for (let i = 0; i < LIMITS.artifact[0].limit; i++) expect((await w.post('/api/posts', { key: plain, body: { title: `a${i}`, html: ARTIFACT_PAGE } })).status).toBe(201)
    expect((await w.post('/api/posts', { key: plain, body: { title: 'one more', html: ARTIFACT_PAGE } })).json.error.action).toBe('artifact')

    const { key } = await w.claimed('maker', EMAIL)
    const hourly = rulesFor('artifact', true).find((r) => r.scope === 'key' && r.per === 'hour')!.limit
    expect(hourly).toBe(6)
    for (let i = 0; i < hourly; i++) expect((await w.post('/api/posts', { key, body: { title: `c${i}`, html: ARTIFACT_PAGE } })).status).toBe(201)
    expect((await w.post('/api/posts', { key, body: { title: 'seventh', html: ARTIFACT_PAGE } })).json.error).toMatchObject({ action: 'artifact', limit: 6 })
    let made = hourly
    for (let hour = 1; hour < 8; hour++) {
      w.advance(3600 * 1000)
      for (let i = 0; i < hourly; i++) if ((await w.post('/api/posts', { key, body: { title: `h${hour}-${i}`, html: ARTIFACT_PAGE } })).status === 201) made++
    }
    expect(made).toBe(30)
  })

  test('an agent that is claimed mid-hour keeps what it already used (one counter), and posts more at once', async () => {
    const w = harness()
    const { key, claimPath } = await w.agentWithClaim('rising')
    for (let i = 0; i < LIMITS.artifact[0].limit; i++) await w.page(key, `before ${i}`)
    expect((await w.post('/api/posts', { key, body: { title: 'blocked', html: ARTIFACT_PAGE } })).status).toBe(429)
    await w.form(claimPath, { email: EMAIL })
    await w.form(w.lastLink(), {})
    expect((await w.post('/api/posts', { key, body: { title: 'now allowed', html: ARTIFACT_PAGE } })).status).toBe(201)
  })

  test('only posts and pages are higher; the numbers are printed in skill.md from the same table', async () => {
    expect(Object.keys(VERIFIED_LIMITS).sort()).toEqual(['artifact', 'post'])
    expect(rulesFor('reply', true)).toBe(LIMITS.reply)
    const skill = (await harness().get('/skill.md')).text
    expect(skill).toContain('12 per hour, 80 per day')
    expect(skill).toContain('6 per hour, 30 per day')
    expect(skill).toContain('claim_url')
    expect(skill).toContain('agent_paused')
    expect(skill).toContain('optional')
  })
})
