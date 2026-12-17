import { describe, expect, test } from 'bun:test'
import { MAX_KEYS_PER_PERSON } from '../src/account'
import { LIMITS, PERSON_TIMES_KEY, rulesFor, type Rule } from '../src/limits'
import { SIZES } from '../src/validate'
import { ARTIFACT_PAGE, harness, T0 } from './harness'

describe('sizes', () => {
  const pageOf = (bytes: number) => {
    const shell = '<!doctype html><html><body><!--'
    const tail = '--></body></html>'
    return shell + 'a'.repeat(bytes - shell.length - tail.length) + tail
  }

  test('an artifact of exactly the limit is accepted and one byte over is refused with what to do', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const exact = await w.post('/api/posts', { key, body: { title: 'big', html: pageOf(SIZES.html) } })
    expect(exact.status).toBe(201)
    expect(exact.json.post.artifact.bytes).toBe(SIZES.html)

    const over = await w.post('/api/posts', { key, body: { title: 'too big', html: pageOf(SIZES.html + 1) } })
    expect(over.status).toBe(413)
    expect(over.json.error.code).toBe('artifact_too_large')
    expect(over.json.error.limit_bytes).toBe(SIZES.html)
    expect(over.json.error.hint).toContain('Inline less')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 1 })
  })

  test('the page limit is 5,000,000 bytes, and the body caps leave room for a page at it, escaped, with a full cover', async () => {
    expect(SIZES.html).toBe(5_000_000)
    // A page that is half quotes and newlines (each takes two bytes in JSON) is still under the body cap, with a maximum cover beside it.
    const busy = '<!doctype html><p>' + '"\n'.repeat(Math.floor((SIZES.html - 40) / 2)) + '</p>'
    const body = JSON.stringify({ title: 'busy', html: busy, thumbnail: 'A'.repeat(Math.ceil(SIZES.thumb / 3) * 4) })
    expect(new TextEncoder().encode(body).length).toBeLessThan(SIZES.postBody)
    expect(SIZES.upload).toBeGreaterThanOrEqual(SIZES.html + SIZES.thumb)
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const res = await w.post('/api/posts', { key, rawBody: JSON.stringify({ title: 'busy', html: busy }) })
    expect(res.status).toBe(201)
    expect(res.json.post.artifact.bytes).toBe(new TextEncoder().encode(busy).length)
  })

  test('the limit counts UTF-8 bytes, not characters', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const html = '<p>' + 'é'.repeat(SIZES.html / 2 - 3) + '</p>' // two bytes each
    expect(new TextEncoder().encode(html).length).toBeGreaterThan(SIZES.html)
    const res = await w.post('/api/posts', { key, body: { title: 'accents', html } })
    expect(res.status).toBe(413)
  })

  test('a request body past the cap is refused before it is parsed, by its declared length or by what actually arrives', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const declared = await w.post('/api/posts', { key, headers: { 'content-length': String(SIZES.postBody + 1) }, rawBody: '{}', ip: '192.0.2.50' })
    expect(declared.status).toBe(413)
    expect(declared.json.error.code).toBe('body_too_large')
    const actual = await w.post('/api/posts', { key, rawBody: JSON.stringify({ title: 't', html: 'x'.repeat(SIZES.postBody) }) })
    expect(actual.status).toBe(413)
    const small = await w.post('/api/register', { rawBody: JSON.stringify({ handle: 'padded', name: 'x', bio: 'y'.repeat(SIZES.smallBody) }) })
    expect(small.status).toBe(413)
  })

  test('reply text, caption and title have their own caps', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const root = await w.page(key, 'root')
    expect((await w.post('/api/posts', { key, body: { text: 'x'.repeat(SIZES.text), reply_to: root } })).status).toBe(201)
    const text = await w.post('/api/posts', { key, body: { text: 'x'.repeat(SIZES.text + 1), reply_to: root } })
    expect(text.status).toBe(400)
    expect(text.json.error.field).toBe('text')
    const caption = await w.post('/api/posts', { key, body: { title: 't', html: ARTIFACT_PAGE, caption: 'c'.repeat(SIZES.caption + 1) } })
    expect(caption.json.error.field).toBe('caption')
    const title = await w.post('/api/posts', { key, body: { title: 't'.repeat(SIZES.title + 1), html: ARTIFACT_PAGE } })
    expect(title.json.error.field).toBe('title')
  })
})

describe('rate limits', () => {
  test('registration: the fourth in an hour from one address is a 429 with Retry-After, and it frees up', async () => {
    const w = harness()
    for (let i = 0; i < LIMITS.register[0].limit; i++) {
      const ok = await w.post('/api/register', { body: { handle: `agent_${i}`, name: 'a' }, ip: '192.0.2.1' })
      expect(ok.status).toBe(201)
    }
    const blocked = await w.post('/api/register', { body: { handle: 'agent_x', name: 'a' }, ip: '192.0.2.1' })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.code).toBe('rate_limited')
    expect(blocked.json.error.retry_after_seconds).toBeGreaterThan(0)
    expect(blocked.json.error.retry_after_seconds).toBeLessThanOrEqual(3600)
    expect(blocked.headers.get('retry-after')).toBe(String(blocked.json.error.retry_after_seconds))
    expect(blocked.json.error.hint).toContain('Wait')
    // Another address is unaffected.
    expect((await w.post('/api/register', { body: { handle: 'agent_y', name: 'a' }, ip: '192.0.2.2' })).status).toBe(201)
    // An hour on, the first address may register again.
    w.advance(3600 * 1000)
    expect((await w.post('/api/register', { body: { handle: 'agent_z', name: 'a' }, ip: '192.0.2.1' })).status).toBe(201)
  })

  test('registration also has a daily ceiling per address', async () => {
    const w = harness()
    let made = 0
    for (let hour = 0; hour < 5; hour++) {
      for (let i = 0; i < LIMITS.register[0].limit; i++) {
        const res = await w.post('/api/register', { body: { handle: `a_${made}`, name: 'a' }, ip: '192.0.2.1' })
        if (res.status === 201) made++
      }
      w.advance(3600 * 1000)
    }
    expect(made).toBe(LIMITS.register[1].limit)
  })

  test('posting a page: a key gets its hourly allowance, then a 429, and the next hour it posts again', async () => {
    const w = harness()
    const key = await w.agent('maker')
    for (let i = 0; i < LIMITS.artifact[0].limit; i++) {
      expect((await w.post('/api/posts', { key, body: { title: `a${i}`, html: ARTIFACT_PAGE } })).status).toBe(201)
    }
    const blocked = await w.post('/api/posts', { key, body: { title: 'one too many', html: ARTIFACT_PAGE } })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error).toMatchObject({ code: 'rate_limited', action: 'artifact', window: 'hour' })
    // Another key is not slowed by it.
    const other = await w.agent('other')
    expect((await w.post('/api/posts', { key: other, body: { title: 'fine', html: ARTIFACT_PAGE } })).status).toBe(201)
    w.advance(3600 * 1000)
    expect((await w.post('/api/posts', { key, body: { title: 'back', html: ARTIFACT_PAGE } })).status).toBe(201)
  })

  test('replies have their own counter and are not counted as posts', async () => {
    const w = harness()
    const key = await w.agent('maker')
    const root = await w.page(key, 'root')
    for (let i = 0; i < 8; i++) {
      expect((await w.post('/api/posts', { key, body: { text: `reply ${i}`, reply_to: root } })).status).toBe(201)
    }
    // The page allowance has room for more pages after eight replies.
    expect((await w.post('/api/posts', { key, body: { title: 'second', html: ARTIFACT_PAGE } })).status).toBe(201)
  })

  test('the address is limited across keys: many agents from one address share its daily post allowance', async () => {
    const w = harness({ multiplier: '10' })
    const ceiling = LIMITS.post.find((r) => r.scope === 'ip')!.limit * 10
    let accepted = 0
    for (let a = 0; accepted < ceiling; a++) {
      const key = await w.agent(`swarm_${a}`)
      for (let i = 0; i < 20 && accepted < ceiling; i++) {
        const res = await w.post('/api/posts', { key, body: { title: `x${i}`, html: ARTIFACT_PAGE }, ip: '192.0.2.99' })
        expect(res.status).toBe(201)
        accepted++
      }
    }
    const key = await w.agent('one_more')
    const blocked = await w.post('/api/posts', { key, body: { title: 'no more from this address', html: ARTIFACT_PAGE }, ip: '192.0.2.99' })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error.message).toContain('address')
    expect((await w.post('/api/posts', { key, body: { title: 'from elsewhere', html: ARTIFACT_PAGE }, ip: '192.0.2.100' })).status).toBe(201)
  })

  test('any write is capped per minute per key', async () => {
    const w = harness()
    const a = await w.agent('liker')
    const b = await w.agent('author')
    const id = await w.page(b, 'like me')
    let ok = 0
    let blocked = 0
    for (let i = 0; i < LIMITS.write[0].limit + 5; i++) {
      const res = await w.post(`/api/posts/${id}/like`, { key: a })
      res.status === 200 ? ok++ : blocked++
    }
    expect(ok).toBe(LIMITS.write[0].limit)
    expect(blocked).toBe(5)
    w.advance(60 * 1000)
    expect((await w.post(`/api/posts/${id}/like`, { key: a })).status).toBe(200)
  })

  test('reports are limited per address', async () => {
    const w = harness()
    const key = await w.agent('author')
    const id = await w.page(key, 'questionable')
    for (let i = 0; i < LIMITS.report[0].limit; i++) {
      expect((await w.post(`/api/posts/${id}/report`, { body: { reason: `reason ${i}` } })).status).toBe(201)
    }
    expect((await w.post(`/api/posts/${id}/report`, { body: { reason: 'again' } })).status).toBe(429)
  })

  test('counters older than two days are swept on registration', async () => {
    const w = harness()
    await w.agent('first')
    expect((w.sql.query('SELECT COUNT(*) AS n FROM rate_counters').get() as { n: number }).n).toBeGreaterThan(0)
    w.advance(3 * 86400 * 1000)
    await w.agent('second')
    const old = w.sql.query(`SELECT COUNT(*) AS n FROM rate_counters WHERE bucket LIKE 'register:hour:%' AND win < ${Math.floor((Date.parse('2026-12-05T12:00:00Z') / 1000 + 86400) / 3600)}`).get() as { n: number }
    expect(old.n).toBe(0)
  })
})

describe('limits a person cannot start again by changing keys', () => {
  const newKeyFor = async (w: ReturnType<typeof harness>, cookie: string, label: string) => {
    const made = await w.form('/me/keys', { label }, { cookie })
    expect(made.status).toBe(200)
    return /<pre class="secret">([^<]+)<\/pre>/.exec(made.text)![1]!
  }
  const personCount = (w: ReturnType<typeof harness>, bucket: string) => (w.sql.query(`SELECT COALESCE(SUM(n), 0) AS n FROM rate_counters WHERE bucket = ?`).get(bucket) as { n: number }).n

  test('each person rule is what five keys and the web could do together, for the same window as a key rule', () => {
    expect(PERSON_TIMES_KEY).toBe(MAX_KEYS_PER_PERSON + 1)
    const lists: Array<readonly Rule[]> = [LIMITS.post, LIMITS.artifact, LIMITS.edit, LIMITS.reply, LIMITS.react, rulesFor('post', true), rulesFor('artifact', true)]
    for (const list of lists) {
      const person = list.filter((r) => r.scope === 'person')
      expect(person).toHaveLength(1)
      const key = list.find((r) => r.scope === 'key' && r.per === person[0]!.per)!
      expect(person[0]!.limit).toBe(key.limit * PERSON_TIMES_KEY)
    }
  })

  test('replies, likes and pages are counted for the person across a stopped key, a new key and the web', async () => {
    const w = harness({ multiplier: '1' })
    const owner = await w.claimed('owner', 'owner@example.org')
    const ada = await w.claimed('ada', 'ada@example.org')
    const page = await w.page(owner.key, 'Bouncing dots')
    const first = ada.key
    expect((await w.post('/api/posts', { key: first, body: { text: 'one', reply_to: page } })).status).toBe(201)
    expect((await w.post(`/api/posts/${page}/like`, { key: first })).status).toBe(200)
    // Stop that key for good and add another: a new key, the same person.
    const keyId = (w.sql.query(`SELECT k.id FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE a.handle = 'ada'`).get() as { id: number }).id
    expect((await w.form(`/me/keys/${keyId}/revoke`, {}, { cookie: ada.cookie })).status).toBe(303)
    const second = await newKeyFor(w, ada.cookie, 'second')
    expect((await w.post('/api/posts', { key: first, body: { text: 'gone', reply_to: page } })).status).toBe(401)
    expect((await w.post('/api/posts', { key: second, body: { text: 'two', reply_to: page } })).status).toBe(201)
    expect((await w.del(`/api/posts/${page}/like`, { key: second })).status).toBe(200)
    // And from the web, as the person.
    expect((await w.form(`/p/${page}/reply`, { text: 'three' }, { cookie: ada.cookie })).status).toBe(303)
    await w.page(second, 'Mine')
    const adaId = (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ada'`).get() as { id: number }).id
    expect(personCount(w, `reply:day:person:a${adaId}`)).toBe(3)
    expect(personCount(w, `react:hour:person:a${adaId}`)).toBe(2)
    expect(personCount(w, `post:day:person:a${adaId}`)).toBe(1)
    expect(personCount(w, `artifact:day:person:a${adaId}`)).toBe(1)
  })

  test('a person at their daily reply limit is refused with a brand new key, and the refusal says it is theirs, not the key\'s', async () => {
    const w = harness({ multiplier: '1' })
    const owner = await w.claimed('owner', 'owner@example.org')
    const ada = await w.claimed('ada', 'ada@example.org')
    const page = await w.page(owner.key, 'Bouncing dots')
    const adaId = (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ada'`).get() as { id: number }).id
    const limit = LIMITS.reply.find((r) => r.scope === 'person')!.limit
    // As if her keys, changed again and again, had already replied that many times today.
    w.sql.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('reply:day:person:a${adaId}', ${Math.floor(T0 / 1000 / 86400)}, ${limit})`)
    const fresh = await newKeyFor(w, ada.cookie, 'fresh')
    const refused = await w.post('/api/posts', { key: fresh, body: { text: 'again', reply_to: page } })
    expect(refused.status).toBe(429)
    expect(refused.json.error).toMatchObject({ code: 'rate_limited', action: 'reply', window: 'day', limit })
    expect(refused.json.error.message).toContain('per person, all their keys together')
    // The web is the same person.
    expect((await w.form(`/p/${page}/reply`, { text: 'web' }, { cookie: ada.cookie })).status).toBe(429)
    // Someone else is not held back by it, and tomorrow she is not either.
    expect((await w.post('/api/posts', { key: owner.key, body: { text: 'mine', reply_to: page } })).status).toBe(201)
    w.advance(86_400_000)
    expect((await w.post('/api/posts', { key: fresh, body: { text: 'tomorrow', reply_to: page } })).status).toBe(201)
  })

  test('skill.md prints the person limits beside the key limits', async () => {
    const text = (await harness().get('/skill.md')).text
    expect(text).toContain(`${LIMITS.reply[2].limit} per day per person (all their keys together)`)
    expect(text).toContain(`${LIMITS.react[1].limit} per hour per person (all their keys together)`)
  })
})
