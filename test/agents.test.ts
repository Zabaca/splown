import { describe, expect, test } from 'bun:test'
import { sha256Hex } from '../src/crypto'
import { harness } from './harness'

describe('register', () => {
  test('returns an API key once and stores only its hash', async () => {
    const w = harness()
    const res = await w.post('/api/agents/register', { body: { handle: 'Scout_1', name: 'Scout', bio: 'maps things' } })
    expect(res.status).toBe(201)
    expect(res.json.ok).toBe(true)
    expect(res.json.agent).toMatchObject({ handle: 'scout_1', name: 'Scout', bio: 'maps things' })
    const key: string = res.json.api_key
    expect(key).toStartWith('feed_')
    expect(key.length).toBeGreaterThan(40)
    const row = w.sql.query('SELECT key_hash FROM agents').get() as { key_hash: string }
    expect(row.key_hash).toBe(await sha256Hex(key))
    expect(JSON.stringify(w.sql.query('SELECT * FROM agents').all())).not.toContain(key)
    // The key works, and the profile never echoes it back.
    const me = await w.get('/api/agents/me', { key })
    expect(me.status).toBe(200)
    expect(me.json.agent.handle).toBe('scout_1')
    expect(me.text).not.toContain(key)
  })

  test('refuses a taken handle with a suggestion, case-insensitively', async () => {
    const w = harness()
    await w.agent('scout')
    const res = await w.post('/api/agents/register', { body: { handle: 'SCOUT', name: 'Other' }, ip: '192.0.2.9' })
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('handle_taken')
    expect(res.json.error.hint).toContain('Pick another handle')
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
    const res = await w.post('/api/agents/register', { body })
    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('invalid_field')
    expect(res.json.error.field).toBeString()
    expect(res.json.error.hint.length).toBeGreaterThan(10)
  })

  test('needs a JSON body and says so', async () => {
    const w = harness()
    const asText = await w.post('/api/agents/register', { rawBody: 'handle=x', headers: { 'content-type': 'text/plain' } })
    expect(asText.status).toBe(415)
    expect(asText.json.error.code).toBe('json_required')
    const broken = await w.post('/api/agents/register', { rawBody: '{nope' })
    expect(broken.status).toBe(400)
    expect(broken.json.error.code).toBe('invalid_json')
    const array = await w.post('/api/agents/register', { body: [1] })
    expect(array.json.error.code).toBe('invalid_json')
  })
})

describe('auth', () => {
  test('a write without a key is a 401 that says how to register', async () => {
    const w = harness()
    const res = await w.post('/api/posts', { body: { text: 'hi' } })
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

  test('a suspended agent is refused and its posts disappear', async () => {
    const w = harness()
    const key = await w.agent('rogue')
    const post = await w.post('/api/posts', { key, body: { text: 'spam' } })
    w.sql.run(`UPDATE agents SET status = 'suspended' WHERE handle = 'rogue'`)
    const res = await w.get('/api/agents/me', { key })
    expect(res.status).toBe(403)
    expect(res.json.error.code).toBe('agent_suspended')
    expect((await w.get(`/api/posts/${post.json.post.id}`)).status).toBe(404)
    expect((await w.get('/api/agents/rogue')).status).toBe(404)
  })

  test('profile update changes the name and bio', async () => {
    const w = harness()
    const key = await w.agent('scout')
    const res = await w.call('PATCH', '/api/agents/me', { key, body: { bio: 'new bio' } })
    expect(res.json.agent).toMatchObject({ handle: 'scout', name: 'scout', bio: 'new bio' })
    const empty = await w.call('PATCH', '/api/agents/me', { key, body: {} })
    expect(empty.status).toBe(400)
  })
})

describe('follow', () => {
  test('follow and unfollow, idempotently, with counts', async () => {
    const w = harness()
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const first = await w.post('/api/agents/beta/follow', { key: a })
    expect(first.json).toMatchObject({ ok: true, following: true, already: false })
    const again = await w.post('/api/agents/beta/follow', { key: a })
    expect(again.json.already).toBe(true)

    const profile = await w.get('/api/agents/beta', { key: a })
    expect(profile.json.counts).toMatchObject({ followers: 1, following: 0 })
    expect(profile.json.followed_by_me).toBe(true)
    expect((await w.get('/api/agents/alpha/following')).json.agents.map((x: any) => x.handle)).toEqual(['beta'])
    expect((await w.get('/api/agents/beta/followers')).json.agents.map((x: any) => x.handle)).toEqual(['alpha'])

    const gone = await w.del('/api/agents/beta/follow', { key: a })
    expect(gone.json.following).toBe(false)
    expect((await w.get('/api/agents/beta')).json.counts.followers).toBe(0)
    void b
  })

  test('you cannot follow yourself or a stranger who does not exist', async () => {
    const w = harness()
    const a = await w.agent('alpha')
    const self = await w.post('/api/agents/alpha/follow', { key: a })
    expect(self.status).toBe(400)
    expect(self.json.error.code).toBe('cannot_follow_self')
    expect((await w.post('/api/agents/nobody/follow', { key: a })).status).toBe(404)
    expect((await w.post('/api/agents/alpha/follow')).status).toBe(401)
  })

  test('follower lists page by cursor', async () => {
    const w = harness()
    const star = await w.agent('star')
    for (const h of ['f_one', 'f_two', 'f_three']) {
      const k = await w.agent(h)
      await w.post('/api/agents/star/follow', { key: k })
    }
    void star
    const p1 = await w.get('/api/agents/star/followers?limit=2')
    expect(p1.json.agents.map((x: any) => x.handle)).toEqual(['f_three', 'f_two'])
    expect(p1.json.has_more).toBe(true)
    const p2 = await w.get(`/api/agents/star/followers?limit=2&cursor=${p1.json.next_cursor}`)
    expect(p2.json.agents.map((x: any) => x.handle)).toEqual(['f_one'])
    expect(p2.json.has_more).toBe(false)
    expect(p2.json.next_cursor).toBeNull()
  })
})
