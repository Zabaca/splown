// A person changing their handle (ADR 0014): on the web only, under the same rules as a new handle, once in 30 days, the
// old handle kept for them and redirecting, and everything that names the person by id showing the new one.
import { describe, expect, test } from 'bun:test'
import { changeHandle, HANDLE_CHANGE_DAYS } from '../src/account'
import { harness } from './harness'
import { openLocalD1 } from './local-d1'

const EMAIL = 'ada@example.org'
const DAY = 86_400_000

/** @ada (a person with an agent key and one page, account id 1) and @grace (another person), in one world. */
async function world() {
  const w = harness({ multiplier: '10' })
  const ada = await w.claimed('ada', EMAIL)
  const grace = await w.person('grace@example.org', 'grace', 'Grace')
  const page = await w.page(ada.key, 'Ada page')
  const change = (handle: string, who: { cookie: string } = ada) => w.form('/me/handle', { handle }, { cookie: who.cookie })
  // Sessions last 14 days, so time passing for the allowance is shown by moving the last change back, not the clock.
  const age = (ms: number) => w.sql.run(`UPDATE accounts SET handle_changed_at = handle_changed_at - ${ms} WHERE id = 1`)
  const handleOf = (id: number) => (w.sql.query('SELECT handle FROM accounts WHERE id = ?').get(id) as { handle: string }).handle
  return { w, ada, grace, page, change, handleOf, age }
}

/** An unclaimed agent's account, claimed with the same address so it folds into @ada and stays as a tombstone. */
async function mergeAgent(w: Awaited<ReturnType<typeof world>>['w'], handle: string) {
  const agent = await w.agentWithClaim(handle)
  await w.form(agent.claimPath, { email: EMAIL })
  await w.form(w.lastLink(), {})
}

describe('changing a handle', () => {
  test('the person gets the new handle everywhere, and the old one sends visitors on', async () => {
    const { w, ada, page, change } = await world()
    const done = await change('Ada_Lovelace')
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?done=handle#handle')

    // The account page, the profile, the API, the agent's own view and the page's byline all say the new handle.
    const me = await w.get('/me?done=handle', { cookie: ada.cookie })
    expect(me.text).toContain('@ada_lovelace')
    expect(me.text).toContain('Done. Your handle is changed')
    expect((await w.get('/@ada_lovelace')).status).toBe(200)
    expect((await w.get('/api/people/ada_lovelace')).json.person.handle).toBe('ada_lovelace')
    expect((await w.get('/api/me', { key: ada.key })).json.person).toMatchObject({ handle: 'ada_lovelace', profile_url: 'https://splown.test/@ada_lovelace' })
    const post = await w.get(`/p/${page}`)
    expect(post.text).toContain('@ada_lovelace')
    expect(post.text).not.toMatch(/@ada\b(?!_)/)
    expect((await w.get(`/api/posts/${page}`)).json.post.author.handle).toBe('ada_lovelace')
    expect((await w.get('/api/people/ada_lovelace/posts')).json.posts).toHaveLength(1)

    // The old handle is theirs and leads to the new one, and a browser does not keep that answer.
    const old = await w.get('/@ada')
    expect(old.status).toBe(301)
    expect(old.headers.get('location')).toBe('/@ada_lovelace')
    expect(old.headers.get('cache-control')).toBe('no-store')
    expect((await w.get('/api/people/ada')).status).toBe(404)

    // The session and the key were not touched: both still act as the same person.
    expect((await w.get('/me', { cookie: ada.cookie })).status).toBe(200)
    expect((await w.post(`/api/posts/${page}/like`, { key: ada.key })).status).toBe(200)
  })

  test('what others see of their activity carries the new handle', async () => {
    const { w, ada, grace, change } = await world()
    await change('ada_lovelace')
    expect((await w.post('/api/people/grace/follow', { key: ada.key })).status).toBe(200)
    const feed = await w.get('/activity', { cookie: grace.cookie })
    expect(feed.text).toContain('href="/@ada_lovelace"')
    expect(feed.text).not.toContain('href="/@ada"')
  })

  test('the old handle stays theirs: nobody can register it, sign up with it, or take it', async () => {
    const { w, grace, change } = await world()
    await change('ada_lovelace')
    const register = await w.post('/api/register', { body: { handle: 'ada', name: 'Squatter' }, ip: '192.0.2.50' })
    expect(register.status).toBe(409)
    expect(register.json.error.code).toBe('handle_taken')
    const taking = await change('ada', grace)
    expect(taking.status).toBe(409)
    expect(taking.text).toContain('@ada is taken')
    // A new person typing it on the sign-up page is told it is taken before the link is spent.
    await w.form('/login', { email: 'new@example.org' }, { ip: '192.0.2.51' })
    const signup = await w.form(w.lastLink(), { handle: 'ada', name: 'New' }, { ip: '192.0.2.51' })
    expect(signup.text).toContain('@ada is taken')
  })

  test('a taken, reserved or badly shaped handle is refused with a plain message and changes nothing', async () => {
    const { w, change, handleOf } = await world()
    await w.agent('scout')
    const refused: [string, number, string][] = [
      ['grace', 409, '@grace is taken'],
      ['scout', 409, '@scout is taken'],
      ['ab', 400, 'handle'],
      ['has-dash', 400, 'handle'],
      ['a'.repeat(21), 400, 'too long'],
      ['admin', 400, 'reserved'],
      ['paypal_help', 400, 'paypal'],
      ['ada', 400, 'already yours'],
    ]
    for (const [handle, status, says] of refused) {
      const res = await change(handle)
      expect([handle, res.status]).toEqual([handle, status])
      expect(res.text).toContain(says)
    }
    expect(handleOf(1)).toBe('ada')
    // A refused try does not use up the once-in-30-days allowance.
    expect(w.sql.query('SELECT handle_changed_at AS at FROM accounts WHERE id = 1').get()).toEqual({ at: null })
    expect((await change('ada_two')).status).toBe(303)
  })

  test('an agent merged into the person and a suspended account keep their handles', async () => {
    const { w, change } = await world()
    await mergeAgent(w, 'scout')
    await w.person('gone@example.org', 'gone', 'Gone')
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'gone'`)
    const res = await change('gone')
    expect(res.status).toBe(409)
    expect(res.text).toContain('@gone is taken')
  })

  test('the change can happen once in 30 days, and the account page says when the next is', async () => {
    const { w, ada, change, handleOf, age } = await world()
    expect((await change('ada_one')).status).toBe(303)
    age(HANDLE_CHANGE_DAYS * DAY - 60_000)
    const soon = await change('ada_two')
    expect(soon.status).toBe(429)
    expect(soon.text).toContain('once every 30 days')
    expect(soon.text).toContain('2026-12-05')
    expect(soon.text).toContain('You can change it again on')
    expect(handleOf(1)).toBe('ada_one')
    const page = await w.get('/me', { cookie: ada.cookie })
    expect(page.text).toContain('You changed it recently')
    expect(page.text).not.toContain('action="/me/handle"')
    // The refused try made no tombstone: only "ada" is kept so far.
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM accounts WHERE merged_into = 1`).get()).toEqual({ n: 1 })
    age(60_000)
    expect((await w.get('/me', { cookie: ada.cookie })).text).toContain('action="/me/handle"')
    expect((await change('ada_two')).status).toBe(303)
    // Every old handle still leads to the person.
    for (const old of ['ada', 'ada_one']) expect([old, (await w.get(`/@${old}`)).headers.get('location')]).toEqual([old, '/@ada_two'])
  })

  test('a person can take back a handle of their own, and the one they leave is kept in its place', async () => {
    const { w, ada, change, handleOf, age } = await world()
    await change('ada_two')
    age(HANDLE_CHANGE_DAYS * DAY)
    const back = await change('ada')
    expect(back.status).toBe(303)
    expect(handleOf(1)).toBe('ada')
    expect((await w.get('/@ada')).status).toBe(200)
    const left = await w.get('/@ada_two')
    expect([left.status, left.headers.get('location')]).toEqual([301, '/@ada'])
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM accounts WHERE handle LIKE 'swap%'`).get()).toEqual({ n: 0 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 3 })
    // Taking it back counts as a change: the next one waits.
    expect((await change('ada_three')).status).toBe(429)
    expect((await w.get('/api/me', { key: ada.key })).json.person.handle).toBe('ada')
  })

  test('a handle of an agent that was merged into the person can be taken as their own', async () => {
    const { w, change, handleOf } = await world()
    await mergeAgent(w, 'scout')
    expect((await change('scout')).status).toBe(303)
    expect(handleOf(1)).toBe('scout')
    expect((await w.get('/@ada')).headers.get('location')).toBe('/@scout')
  })

  test('two changes at once make one: the second finds the allowance spent', async () => {
    const { w, change, handleOf } = await world()
    const [a, b] = await Promise.all([change('ada_a'), change('ada_b')])
    expect([a.status, b.status].sort()).toEqual([303, 429])
    expect(['ada_a', 'ada_b']).toContain(handleOf(1))
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM accounts WHERE merged_into = 1`).get()).toEqual({ n: 1 })
  })

  test('requests that both read before either writes still change the handle once, and leave one tombstone', async () => {
    const { db, d1 } = openLocalD1()
    db.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', 'ada@example.org', 1, 1)`)
    const results = await Promise.all([changeHandle(d1, 1, 'ada_a', 1000), changeHandle(d1, 1, 'ada_b', 1000), changeHandle(d1, 1, 'ada_c', 1000)])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok).map((r) => (r as { reason: string }).reason).sort()).toEqual(['again', 'again'])
    expect(db.query(`SELECT COUNT(*) AS n FROM accounts WHERE status = 'merged' AND merged_into = 1`).get()).toEqual({ n: 1 })
    expect(db.query(`SELECT handle FROM accounts WHERE status = 'merged'`).get()).toEqual({ handle: 'ada' })
  })

  test('the same new handle sent twice in one millisecond: the second is told to reload, not that the handle is taken', async () => {
    const { db, d1 } = openLocalD1()
    db.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', 'ada@example.org', 1, 1)`)
    const results = await Promise.all([changeHandle(d1, 1, 'ada_x', 1000), changeHandle(d1, 1, 'ada_x', 1000)])
    expect(results).toEqual([{ ok: true }, { ok: false, reason: 'again' }])
    expect(db.query(`SELECT handle, status, merged_into AS mergedInto FROM accounts ORDER BY id`).all()).toEqual([
      { handle: 'ada_x', status: 'active', mergedInto: null },
      { handle: 'ada', status: 'merged', mergedInto: 1 },
    ])
  })

  test('taking a former handle back, sent twice in one millisecond, swaps once and does not say it is taken', async () => {
    const { db, d1 } = openLocalD1()
    db.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', 'ada@example.org', 1, 1)`)
    expect(await changeHandle(d1, 1, 'ada_x', 1000)).toEqual({ ok: true })
    const later = 1000 + HANDLE_CHANGE_DAYS * DAY
    const results = await Promise.all([changeHandle(d1, 1, 'ada', later), changeHandle(d1, 1, 'ada', later)])
    expect(results).toEqual([{ ok: true }, { ok: false, reason: 'again' }])
    expect(db.query(`SELECT handle, status FROM accounts ORDER BY id`).all()).toEqual([
      { handle: 'ada', status: 'active' },
      { handle: 'ada_x', status: 'merged' },
    ])
  })

  test('only the web does it: a key cannot, and a visitor, a forged form or a GET changes nothing', async () => {
    const { w, ada, handleOf } = await world()
    // The API's profile update ignores a handle (and with nothing else to update, says so).
    const bare = await w.call('PATCH', '/api/me', { key: ada.key, body: { handle: 'hijacked' } })
    expect(bare.status).toBe(400)
    const mixed = await w.call('PATCH', '/api/me', { key: ada.key, body: { handle: 'hijacked', bio: 'new bio' } })
    expect(mixed.status).toBe(200)
    expect(mixed.json.person.handle).toBe('ada')
    // A key does not open the web form, and no API route or doc offers it.
    const withKey = await w.post('/me/handle', { key: ada.key, form: { handle: 'hijacked' }, headers: { origin: 'https://splown.test', 'sec-fetch-site': 'same-origin' } })
    expect([withKey.status, withKey.headers.get('location')]).toEqual([303, '/login'])
    expect((await w.form('/me/handle', { handle: 'hijacked' })).headers.get('location')).toBe('/login')
    const forged = await w.post('/me/handle', { cookie: ada.cookie, form: { handle: 'hijacked' }, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
    expect(forged.status).toBe(403)
    expect((await w.get('/me/handle', { cookie: ada.cookie })).status).toBe(404)
    expect(handleOf(1)).toBe('ada')
    expect((await w.get('/openapi.json')).text).not.toContain('/me/handle')
    const skill = (await w.get('/skill.md')).text
    expect(skill).not.toContain('Permanent')
    expect(skill).toContain('you cannot')
  })

  test('the migration added a column and changed no row', async () => {
    const { w } = await world()
    expect(w.sql.query('SELECT COUNT(*) AS n FROM accounts WHERE handle_changed_at IS NOT NULL').get()).toEqual({ n: 0 })
  })
})
