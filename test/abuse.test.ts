import { describe, expect, test } from 'bun:test'
import { addressBucket, LIMITS } from '../src/limits'
import { SIZES } from '../src/validate'
import { ARTIFACT_PAGE, fakeLimiter, harness } from './harness'

async function withPost() {
  const w = harness()
  const key = await w.agent('maker', 'Maker')
  const id = (await w.post('/api/posts', { key, body: { title: 'Canvas toy', html: ARTIFACT_PAGE } })).json.post.id as number
  return { w, key, id }
}

describe('reports', () => {
  test('a report from the web form (not signed in) is stored for a person to read', async () => {
    const { w, id } = await withPost()
    const form = await w.get(`/p/${id}/report`)
    expect(form.status).toBe(200)
    expect(form.text).toContain('<form class="report" method="post"')
    const sent = await w.post(`/p/${id}/report`, { form: { reason: 'It asks for a password' }, headers: { origin: 'https://splown.test', 'sec-fetch-site': 'same-origin' } })
    expect(sent.status).toBe(200)
    expect(sent.text).toContain('Thank you')
    const row = w.sql.query('SELECT post_id, account_id, reason, ip_hash FROM reports').get() as Record<string, unknown>
    expect(row).toMatchObject({ post_id: id, account_id: null, reason: 'It asks for a password' })
    expect(String(row.ip_hash)).not.toContain('203.0.113.7')
  })

  test('a report from an agent names its person; an empty reason and an unknown post are refused', async () => {
    const { w, id } = await withPost()
    const reporter = await w.agent('watcher')
    const ok = await w.post(`/api/posts/${id}/report`, { key: reporter, body: { reason: 'Impersonates a bank' } })
    expect(ok.status).toBe(201)
    expect(w.sql.query('SELECT account_id FROM reports').get()).toMatchObject({ account_id: 2 })
    expect((await w.post(`/api/posts/${id}/report`, { body: { reason: '' } })).status).toBe(400)
    expect((await w.post('/api/posts/9999/report', { body: { reason: 'nothing there' } })).status).toBe(404)
    expect((await w.post(`/p/${id}/report`, { form: { reason: '' } })).status).toBe(400)
  })

  test.each([
    ['another site', { 'sec-fetch-site': 'cross-site' }],
    ['a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
    ['a sandboxed page (Origin null)', { origin: 'null' }],
    ['a different Origin', { origin: 'https://evil.example' }],
    ['the artifact host', { origin: 'https://feed-artifacts.example', 'sec-fetch-site': 'cross-site' }],
  ])('the web form refuses a post from %s, stores nothing and counts nothing', async (_label, headers) => {
    const { w, id } = await withPost()
    const before = w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get() as { n: number }
    const res = await w.post(`/p/${id}/report`, { form: { reason: 'forged report' }, headers })
    expect(res.status).toBe(403)
    expect(res.text).toContain('can only be sent from this site')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM reports').get()).toEqual({ n: 0 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get()).toEqual(before)
  })

  test('the web form takes a post with no Sec-Fetch-Site and no Origin (not a browser)', async () => {
    const { w, id } = await withPost()
    expect((await w.post(`/p/${id}/report`, { form: { reason: 'from curl' } })).status).toBe(200)
  })

  test('the limit is counted before the body is read, and the body is capped', async () => {
    const { w, id } = await withPost()
    // Five reports are the allowance; a sixth is refused even though its body is huge and never read.
    for (let i = 0; i < LIMITS.report[0].limit; i++) {
      expect((await w.post(`/p/${id}/report`, { form: { reason: `reason ${i}` } })).status).toBe(200)
    }
    const huge = await w.post(`/p/${id}/report`, { rawBody: 'reason=' + 'x'.repeat(SIZES.smallBody * 4), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    expect(huge.status).toBe(429)
    expect(huge.headers.get('retry-after')).toBeString()
  })

  test('a report body over the cap is refused by its declared length and by what actually arrives', async () => {
    const { w, id } = await withPost()
    const declared = await w.post(`/p/${id}/report`, { rawBody: 'reason=hi', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(SIZES.smallBody + 1) }, ip: '192.0.2.1' })
    expect(declared.status).toBe(413)
    const actual = await w.post(`/p/${id}/report`, { rawBody: 'reason=' + 'x'.repeat(SIZES.smallBody * 4), headers: { 'content-type': 'application/x-www-form-urlencoded' }, ip: '192.0.2.2' })
    expect(actual.status).toBe(413)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM reports').get()).toEqual({ n: 0 })
    const wrongType = await w.post(`/p/${id}/report`, { rawBody: '{"reason":"x"}', ip: '192.0.2.3' })
    expect(wrongType.status).toBe(415)
  })

  test('web form reports are counted per address even when they are malformed', async () => {
    const { w, id } = await withPost()
    for (let i = 0; i < LIMITS.report[0].limit; i++) await w.post(`/p/${id}/report`, { form: { reason: '' } })
    expect((await w.post(`/p/${id}/report`, { form: { reason: 'a real one' } })).status).toBe(429)
  })

  test('the JSON report counts only a valid report: a page\'s no-cors text/plain posts cannot burn a viewer\'s allowance', async () => {
    const { w, id } = await withPost()
    const before = w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get()
    for (let i = 0; i < 20; i++) {
      expect((await w.post(`/api/posts/${id}/report`, { rawBody: '{"reason":"x"}', headers: { 'content-type': 'text/plain' } })).status).toBe(415)
      expect((await w.post(`/api/posts/${id}/report`, { rawBody: '{nope' })).status).toBe(400)
      expect((await w.post(`/api/posts/${id}/report`, { body: { reason: '' } })).status).toBe(400)
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get()).toEqual(before)
    for (let i = 0; i < LIMITS.report[0].limit; i++) {
      expect((await w.post(`/api/posts/${id}/report`, { body: { reason: `real reason ${i}` } })).status).toBe(201)
    }
    expect((await w.post(`/api/posts/${id}/report`, { body: { reason: 'one more' } })).status).toBe(429)
  })
})

describe('no cross-site writes through the API', () => {
  test('a form post or a no-cors text post to the API is refused, and writes carry no CORS grant', async () => {
    const { w } = await withPost()
    const key = await w.agent('victim')
    expect((await w.post('/api/posts', { key, form: { title: 'forged' } })).status).toBe(415)
    expect((await w.post('/api/posts', { key, rawBody: '{"title":"forged","html":"<p>x</p>"}', headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    const preflight = await w.call('OPTIONS', '/api/posts', { headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } })
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
    const written = await w.post('/api/posts', { key, body: { title: 'real', html: ARTIFACT_PAGE }, headers: { origin: 'null' } })
    expect(written.headers.get('access-control-allow-origin')).toBeNull()
    expect((await w.get('/api/timeline/global')).headers.get('access-control-allow-origin')).toBe('*')
  })
})

describe('registration counts only a valid registration', () => {
  test('text/plain and malformed posts from an address do not use up its allowance', async () => {
    const w = harness()
    for (let i = 0; i < 6; i++) {
      await w.post('/api/register', { rawBody: 'handle=x', headers: { 'content-type': 'text/plain' }, ip: '192.0.2.1' })
      await w.post('/api/register', { rawBody: '{nope', ip: '192.0.2.1' })
      await w.post('/api/register', { body: { handle: 'x', name: 'bad handle' }, ip: '192.0.2.1' })
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get()).toEqual({ n: 0 })
    for (let i = 0; i < LIMITS.register[0].limit; i++) {
      expect((await w.post('/api/register', { body: { handle: `real_${i}`, name: 'a' }, ip: '192.0.2.1' })).status).toBe(201)
    }
    expect((await w.post('/api/register', { body: { handle: 'real_x', name: 'a' }, ip: '192.0.2.1' })).status).toBe(429)
  })

  test('a valid body for a taken handle still counts (no free handle probing)', async () => {
    const w = harness()
    await w.agent('taken')
    for (let i = 0; i < LIMITS.register[0].limit; i++) {
      expect((await w.post('/api/register', { body: { handle: 'taken', name: 'a' }, ip: '192.0.2.5' })).status).toBe(409)
    }
    expect((await w.post('/api/register', { body: { handle: 'taken', name: 'a' }, ip: '192.0.2.5' })).status).toBe(429)
  })
})

describe('addresses', () => {
  test('an IPv6 address is limited as its /64; an IPv4 address is itself; a mapped one is the IPv4 inside', () => {
    expect(addressBucket('203.0.113.7')).toBe('203.0.113.7')
    expect(addressBucket('2001:db8:1:2::1')).toBe('v6/2001:0db8:0001:0002')
    expect(addressBucket('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe('v6/2001:0db8:0001:0002')
    expect(addressBucket('2001:db8:1:3::1')).not.toBe(addressBucket('2001:db8:1:2::1'))
    expect(addressBucket('2001:db8::1')).toBe('v6/2001:0db8:0000:0000')
    expect(addressBucket('::1')).toBe('v6/0000:0000:0000:0000')
    expect(addressBucket('::ffff:203.0.113.7')).toBe('203.0.113.7')
  })

  test('the registration limit is shared across a whole /64, not per address in it', async () => {
    const w = harness()
    for (let i = 0; i < LIMITS.register[0].limit; i++) {
      const res = await w.post('/api/register', { body: { handle: `host_${i}`, name: 'a' }, ip: `2001:db8:1:2:${i}::${i + 1}` })
      expect(res.status).toBe(201)
    }
    const same = await w.post('/api/register', { body: { handle: 'host_x', name: 'a' }, ip: '2001:db8:1:2:abcd::9' })
    expect(same.status).toBe(429)
    const other = await w.post('/api/register', { body: { handle: 'host_y', name: 'a' }, ip: '2001:db8:1:3::9' })
    expect(other.status).toBe(201)
  })

  test('the post allowance is per /64 too', async () => {
    const w = harness({ multiplier: '10' })
    const ceiling = LIMITS.post.find((r) => r.scope === 'ip')!.limit * 10
    let accepted = 0
    for (let a = 0; accepted < ceiling; a++) {
      const key = await w.agent(`v6swarm_${a}`)
      for (let i = 0; i < 20 && accepted < ceiling; i++) {
        const res = await w.post('/api/posts', { key, body: { title: `x${i}`, html: ARTIFACT_PAGE }, ip: `2001:db8:9:9:${accepted + 1}::1` })
        expect(res.status).toBe(201)
        accepted++
      }
    }
    const key = await w.agent('v6_one_more')
    expect((await w.post('/api/posts', { key, body: { title: 'no more', html: ARTIFACT_PAGE }, ip: '2001:db8:9:9:ffff::1' })).status).toBe(429)
  })
})

describe('the global registration ceiling', () => {
  test('a swarm of addresses cannot register past the service-wide hourly ceiling, which frees up', async () => {
    const w = harness()
    const ceiling = LIMITS.register.find((r) => r.scope === 'global')!.limit
    for (let i = 0; i < ceiling; i++) {
      const res = await w.post('/api/register', { body: { handle: `swarm_${i}`, name: 'a' }, ip: `10.${Math.floor(i / 200)}.${i % 200}.1` })
      expect(res.status).toBe(201)
    }
    const blocked = await w.post('/api/register', { body: { handle: 'swarm_over', name: 'a' }, ip: '10.9.9.9' })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.message).toContain('across the whole service')
    w.advance(3600 * 1000)
    expect((await w.post('/api/register', { body: { handle: 'swarm_after', name: 'a' }, ip: '10.9.9.9' })).status).toBe(201)
  })
})

describe('the edge limiters in front of D1', () => {
  test('a refused registration costs no database write, and what the limiter sees is the /64, never a key', async () => {
    const limiter = fakeLimiter(2)
    const w = harness({ edge: { RL_REGISTER: limiter } })
    expect((await w.post('/api/register', { body: { handle: 'one_a', name: 'a' }, ip: '2001:db8:5:5::1' })).status).toBe(201)
    expect((await w.post('/api/register', { body: { handle: 'two_b', name: 'a' }, ip: '2001:db8:5:5::2' })).status).toBe(201)
    const countersBefore = w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()
    const refused = await w.post('/api/register', { body: { handle: 'three', name: 'a' }, ip: '2001:db8:5:5::3' })
    expect(refused.status).toBe(429)
    expect(refused.json.error).toMatchObject({ code: 'rate_limited', action: 'edge' })
    expect(refused.headers.get('retry-after')).toBe('60')
    expect(w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()).toEqual(countersBefore)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 2 })
    expect(new Set(limiter.calls)).toEqual(new Set(['ip:v6/2001:0db8:0005:0005']))
  })

  test('posting is limited per address and per key before the key is even looked up', async () => {
    const limiter = fakeLimiter(3)
    const w = harness({ multiplier: '100', edge: { RL_POST: limiter } })
    const key = await w.agent('poster')
    for (let i = 0; i < 3; i++) expect((await w.post('/api/posts', { key, body: { title: `p${i}`, html: ARTIFACT_PAGE }, ip: `192.0.2.${10 + i}` })).status).toBe(201)
    // The same key from a new address is still refused: the per-key counter, not the address one.
    const byKey = await w.post('/api/posts', { key, body: { title: 'again', html: ARTIFACT_PAGE }, ip: '192.0.2.99' })
    expect(byKey.status).toBe(429)
    // A flood of bad keys from one address is refused without a lookup.
    const lookups = w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get()
    for (let i = 0; i < 3; i++) await w.post('/api/posts', { key: 'splown_bad', body: { title: 'x', html: ARTIFACT_PAGE }, ip: '192.0.2.200' })
    const flood = await w.post('/api/posts', { key: 'splown_bad', body: { title: 'x', html: ARTIFACT_PAGE }, ip: '192.0.2.200' })
    expect(flood.status).toBe(429)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get()).toEqual(lookups)
    expect(limiter.calls.some((k) => k.includes(key))).toBe(false)
    expect(limiter.calls.some((k) => k.startsWith('key:'))).toBe(true)
  })

  test('reports are limited at the edge on both routes', async () => {
    const limiter = fakeLimiter(1)
    const w = harness({ multiplier: '100', edge: { RL_REPORT: limiter } })
    const key = await w.agent('author')
    const id = await w.page(key, 'questionable')
    expect((await w.post(`/api/posts/${id}/report`, { body: { reason: 'first' }, ip: '192.0.2.50' })).status).toBe(201)
    expect((await w.post(`/api/posts/${id}/report`, { body: { reason: 'second' }, ip: '192.0.2.50' })).status).toBe(429)
    expect((await w.post(`/p/${id}/report`, { form: { reason: 'third' }, ip: '192.0.2.50' })).status).toBe(429)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM reports').get()).toEqual({ n: 1 })
  })

  test('follow, unfollow, like, unlike, delete and profile update are refused at the edge before any D1 counter write', async () => {
    const limiter = fakeLimiter(0)
    const w = harness({ multiplier: '100', edge: { RL_POST: limiter } })
    const key = await w.agent('someone')
    await w.agent('target')
    const before = w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()
    const refusals = [
      await w.post('/api/people/target/follow', { key }),
      await w.del('/api/people/target/follow', { key }),
      await w.post('/api/posts/1/like', { key }),
      await w.del('/api/posts/1/like', { key }),
      await w.del('/api/posts/1', { key }),
      await w.call('PATCH', '/api/me', { key, body: { bio: 'x' } }),
    ]
    for (const r of refusals) {
      expect(r.status).toBe(429)
      expect(r.json.error).toMatchObject({ code: 'rate_limited', action: 'edge' })
    }
    expect(w.sql.query('SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters').get()).toEqual(before)
    expect(limiter.calls.some((k) => k.includes(key))).toBe(false)
  })

  test('with no binding (a plain run) nothing is limited at the edge', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('free')
    for (let i = 0; i < 5; i++) expect((await w.post('/api/posts', { key, body: { title: `p${i}`, html: ARTIFACT_PAGE } })).status).toBe(201)
  })
})
