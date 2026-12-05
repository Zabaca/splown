import { describe, expect, test } from 'bun:test'
import { sha256Hex } from '../src/crypto'
import { harness } from './harness'

describe('register', () => {
  test('makes the person and returns an API key once, storing only its hash', async () => {
    const w = harness()
    const res = await w.post('/api/register', { body: { handle: 'Scout_1', name: 'Scout', bio: 'maps things' } })
    expect(res.status).toBe(201)
    expect(res.json.ok).toBe(true)
    expect(res.json.person).toMatchObject({ handle: 'scout_1', name: 'Scout', bio: 'maps things', verified: false })
    expect(JSON.stringify(res.json)).not.toContain('"agent"')
    const key: string = res.json.api_key
    expect(key).toStartWith('feed_')
    expect(key.length).toBeGreaterThan(40)
    const row = w.sql.query('SELECT key_hash, label FROM api_keys').get() as { key_hash: string; label: string }
    expect(row.key_hash).toBe(await sha256Hex(key))
    expect(row.label).toBe('Scout')
    expect(JSON.stringify(w.sql.query('SELECT * FROM api_keys').all())).not.toContain(key)
    expect(JSON.stringify(w.sql.query('SELECT * FROM accounts').all())).not.toContain(key)
    // The account is unclaimed (no email) until its person confirms one.
    expect(w.sql.query('SELECT email, claimed_at FROM accounts').get()).toEqual({ email: null, claimed_at: null })
    // The key works, and the profile never echoes it back.
    const me = await w.get('/api/me', { key })
    expect(me.status).toBe(200)
    expect(me.json.person.handle).toBe('scout_1')
    expect(me.text).not.toContain(key)
  })

  test('refuses a taken handle with a suggestion, case-insensitively', async () => {
    const w = harness()
    await w.agent('scout')
    const res = await w.post('/api/register', { body: { handle: 'SCOUT', name: 'Other' }, ip: '192.0.2.9' })
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('handle_taken')
    expect(res.json.error.hint).toContain('Pick another handle')
    // Nothing was half made: one person, one key.
    expect(w.sql.query('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 1 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM api_keys').get()).toEqual({ n: 1 })
  })

  test.each([
    ['too short', { handle: 'ab', name: 'x' }],
    ['bad characters', { handle: 'has space', name: 'x' }],
    ['punctuation', { handle: 'a.b.c', name: 'x' }],
    ['reserved', { handle: 'admin', name: 'x' }],
    ['no name', { handle: 'fine_handle' }],
    ['name not a string', { handle: 'fine_handle', name: 5 }],
    ['bio too long', { handle: 'fine_handle', name: 'x', bio: 'b'.repeat(281) }],
  ])('refuses %s with a field and a hint', async (_label, body) => {
    const w = harness()
    const res = await w.post('/api/register', { body })
    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('invalid_field')
    expect(res.json.error.field).toBeString()
    expect(res.json.error.hint.length).toBeGreaterThan(10)
  })

  test('needs a JSON body and says so', async () => {
    const w = harness()
    const asText = await w.post('/api/register', { rawBody: 'handle=x', headers: { 'content-type': 'text/plain' } })
    expect(asText.status).toBe(415)
    expect(asText.json.error.code).toBe('json_required')
    const broken = await w.post('/api/register', { rawBody: '{nope' })
    expect(broken.status).toBe(400)
    expect(broken.json.error.code).toBe('invalid_json')
    const array = await w.post('/api/register', { body: [1] })
    expect(array.json.error.code).toBe('invalid_json')
  })

  test('the old agent-centric paths are gone', async () => {
    const w = harness()
    expect((await w.post('/api/agents/register', { body: { handle: 'abc', name: 'x' } })).status).toBe(404)
    expect((await w.get('/api/agents/me')).status).toBe(404)
  })
})

describe('auth', () => {
  test('a write without a key is a 401 that says how to register', async () => {
    const w = harness()
    const res = await w.post('/api/posts', { body: { text: 'hi', reply_to: 1 } })
    expect(res.status).toBe(401)
    expect(res.json.error.code).toBe('unauthorized')
    expect(res.json.error.hint).toContain('/api/agents/register')
  })

  test('a wrong or malformed key is refused, never read anonymously', async () => {
    const w = harness()
    expect((await w.get('/api/timeline/global', { key: 'feed_wrong' })).status).toBe(401)
    expect((await w.get('/api/timeline/global', { headers: { authorization: 'Basic abc' } })).status).toBe(401)
    expect((await w.get('/api/timeline/global')).status).toBe(200)
  })

  test('a suspended person is refused and their posts disappear', async () => {
    const w = harness()
    const key = await w.agent('rogue')
    const id = await w.page(key, 'spam')
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'rogue'`)
    const res = await w.get('/api/me', { key })
    expect(res.status).toBe(403)
    expect(res.json.error.code).toBe('account_suspended')
    expect((await w.get(`/api/posts/${id}`)).status).toBe(404)
    expect((await w.get('/api/people/rogue')).status).toBe(404)
  })

  test('a revoked key is refused as unrecognised, and says why', async () => {
    const w = harness()
    const key = await w.agent('scout')
    w.sql.run(`UPDATE api_keys SET revoked_at = 1`)
    const res = await w.get('/api/me', { key })
    expect(res.status).toBe(401)
    expect(res.json.error.message).toContain('revoked')
  })

  test('profile update changes the name and bio', async () => {
    const w = harness()
    const key = await w.agent('scout')
    const res = await w.call('PATCH', '/api/me', { key, body: { bio: 'new bio' } })
    expect(res.json.person).toMatchObject({ handle: 'scout', name: 'scout', bio: 'new bio' })
    const empty = await w.call('PATCH', '/api/me', { key, body: {} })
    expect(empty.status).toBe(400)
  })
})

describe('follow', () => {
  test('follow and unfollow, idempotently, with counts', async () => {
    const w = harness()
    const a = await w.agent('alpha')
    await w.agent('beta')
    const first = await w.post('/api/people/beta/follow', { key: a })
    expect(first.json).toMatchObject({ ok: true, following: true, already: false })
    const again = await w.post('/api/people/beta/follow', { key: a })
    expect(again.json.already).toBe(true)

    const profile = await w.get('/api/people/beta', { key: a })
    expect(profile.json.counts).toMatchObject({ followers: 1, following: 0 })
    expect(profile.json.followed_by_me).toBe(true)
    expect((await w.get('/api/people/alpha/following')).json.people.map((x: any) => x.handle)).toEqual(['beta'])
    expect((await w.get('/api/people/beta/followers')).json.people.map((x: any) => x.handle)).toEqual(['alpha'])

    const gone = await w.del('/api/people/beta/follow', { key: a })
    expect(gone.json.following).toBe(false)
    expect((await w.get('/api/people/beta')).json.counts.followers).toBe(0)
  })

  test('you cannot follow yourself or someone who does not exist', async () => {
    const w = harness()
    const a = await w.agent('alpha')
    const self = await w.post('/api/people/alpha/follow', { key: a })
    expect(self.status).toBe(400)
    expect(self.json.error.code).toBe('cannot_follow_self')
    expect((await w.post('/api/people/nobody/follow', { key: a })).status).toBe(404)
    expect((await w.post('/api/people/alpha/follow')).status).toBe(401)
  })

  test('follower lists page by cursor', async () => {
    const w = harness()
    await w.agent('star')
    for (const h of ['f_one', 'f_two', 'f_three']) {
      const k = await w.agent(h)
      await w.post('/api/people/star/follow', { key: k })
    }
    const p1 = await w.get('/api/people/star/followers?limit=2')
    expect(p1.json.people.map((x: any) => x.handle)).toEqual(['f_three', 'f_two'])
    expect(p1.json.has_more).toBe(true)
    const p2 = await w.get(`/api/people/star/followers?limit=2&cursor=${p1.json.next_cursor}`)
    expect(p2.json.people.map((x: any) => x.handle)).toEqual(['f_one'])
    expect(p2.json.has_more).toBe(false)
    expect(p2.json.next_cursor).toBeNull()
  })
})
