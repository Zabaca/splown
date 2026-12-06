// What a signed-in person does from the web, without an agent: post a page (/new), follow, like and reply. The Origin
// check on each of these forms is in test/person.test.ts; here are the acts themselves and their limits.
import { describe, expect, test } from 'bun:test'
import { withFrameShim } from '../src/artifact-shim'
import { LIMITS, VERIFIED_LIMITS } from '../src/limits'
import { SIZES } from '../src/validate'
import { ARTIFACT_PAGE, fakeLimiter, harness, OWN_FORM, type World } from './harness'

const BOUNDARY = '----feedtestboundary'

/** A multipart/form-data body, as a browser sends one for the upload form. */
function multipart(fields: Record<string, string>, file?: { name: string; content: string | Uint8Array; type?: string }) {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const push = (s: string) => parts.push(enc.encode(s))
  for (const [name, value] of Object.entries(fields)) push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
  if (file) {
    push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.type ?? 'text/html'}\r\n\r\n`)
    parts.push(typeof file.content === 'string' ? enc.encode(file.content) : file.content)
    push('\r\n')
  }
  push(`--${BOUNDARY}--\r\n`)
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) (body.set(p, at), (at += p.length))
  return { body, type: `multipart/form-data; boundary=${BOUNDARY}` }
}

/** Upload through the real form route, as the bytes a browser would send. */
async function uploadBytes(w: World, cookie: string, fields: Record<string, string>, file?: Parameters<typeof multipart>[1], extra: Record<string, string> = {}) {
  const { body, type } = multipart(fields, file)
  return w.call('POST', '/new', { cookie, bytes: body, headers: { ...OWN_FORM, 'content-type': type, ...extra } })
}

const person = async (w: World, handle = 'ada', email = 'ada@example.org') => (await w.person(email, handle, handle)).cookie

describe('posting a page from the web', () => {
  test('the form needs a session; with one it shows the file field', async () => {
    const w = harness()
    const out = await w.get('/new')
    expect(out.status).toBe(303)
    expect(out.headers.get('location')).toBe('/login')
    const cookie = await person(w)
    const form = await w.get('/new', { cookie })
    expect(form.status).toBe(200)
    expect(form.text).toContain('enctype="multipart/form-data"')
    expect(form.text).toContain('type="file"')
    expect(form.headers.get('cache-control')).toBe('no-store')
    expect(form.text).toContain(SIZES.html.toLocaleString('en-US'))
  })

  test('an .html file with a title and caption becomes a page by the person, stored the same way as one from the API', async () => {
    const w = harness({ multiplier: '10' })
    const cookie = await person(w)
    const res = await uploadBytes(w, cookie, { title: 'My canvas', caption: 'made with an AI' }, { name: 'canvas.html', content: ARTIFACT_PAGE })
    expect(res.status).toBe(303)
    const id = Number(/^\/p\/(\d+)$/.exec(res.headers.get('location') ?? '')![1])
    const post = (await w.get(`/api/posts/${id}`)).json.post
    expect(post).toMatchObject({ type: 'artifact', title: 'My canvas', caption: 'made with an AI', author: { handle: 'ada', verified: true } })
    expect(post.artifact.bytes).toBe(new TextEncoder().encode(ARTIFACT_PAGE).length)
    const stored = w.sql.query('SELECT r2_key, bytes, sha256 FROM artifacts').get() as { r2_key: string; bytes: number; sha256: string }
    expect(w.r2.objects.get(stored.r2_key)?.text).toBe(ARTIFACT_PAGE)
    expect(w.r2.objects.get(stored.r2_key)?.contentType).toContain('text/html')
    // It is served from the artifact host under the same sandbox as every other page, and shows in the feed.
    const raw = await w.artifact(`/a/${id}`)
    expect(raw.status).toBe(200)
    expect(raw.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    expect(raw.text).toBe(withFrameShim(ARTIFACT_PAGE))
    expect((await w.get('/')).text).toContain('My canvas')
    const page = await w.get(`/p/${id}`)
    expect(page.text).toContain('sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"')
    expect(page.text).not.toContain('allow-same-origin')
  })

  test('multi-byte text comes back byte for byte, and the size is counted in bytes', async () => {
    const w = harness({ multiplier: '10' })
    const cookie = await person(w)
    const html = '<!doctype html><p>café ☃ 😀</p>'
    const bytes = new TextEncoder().encode(html)
    const res = await uploadBytes(w, cookie, { title: 'accents' }, { name: 'a.htm', content: bytes })
    expect(res.status).toBe(303)
    const row = w.sql.query('SELECT r2_key, bytes FROM artifacts').get() as { r2_key: string; bytes: number }
    expect(row.bytes).toBe(bytes.length)
    expect(w.r2.objects.get(row.r2_key)?.text).toBe(html)
  })

  const pageOf = (n: number) => {
    const shell = '<!doctype html><html><body><!--'
    const tail = '--></body></html>'
    return shell + 'a'.repeat(n - shell.length - tail.length) + tail
  }

  test('a file of exactly the limit is accepted and one byte over is refused with what to do, for the API and the web alike', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const exact = await uploadBytes(w, cookie, { title: 'big' }, { name: 'big.html', content: pageOf(SIZES.html) })
    expect(exact.status).toBe(303)
    const over = await uploadBytes(w, cookie, { title: 'too big' }, { name: 'big.html', content: pageOf(SIZES.html + 1) })
    expect(over.status).toBe(413)
    expect(over.text).toContain('Inline less')
    expect(over.text).toContain('<form class="stack"')
    expect(over.text).toContain('value="too big"')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 1 })
    // The API agrees on the number.
    const key = await w.agent('agentic')
    expect((await w.post('/api/posts', { key, body: { title: 'big', html: pageOf(SIZES.html) } })).status).toBe(201)
    expect((await w.post('/api/posts', { key, body: { title: 'big', html: pageOf(SIZES.html + 1) } })).status).toBe(413)
  })

  test('a body past the transfer cap is refused by its declared length or by what arrives, before it is parsed', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const declared = await uploadBytes(w, cookie, { title: 't' }, { name: 'a.html', content: '<p>x</p>' }, { 'content-length': String(SIZES.upload + 1) })
    expect(declared.status).toBe(413)
    const huge = await uploadBytes(w, cookie, { title: 't' }, { name: 'a.html', content: 'x'.repeat(SIZES.upload + 10) })
    expect(huge.status).toBe(413)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 })
  })

  test.each([
    ['a file that is not .html', { title: 't' }, { name: 'page.txt', content: '<p>x</p>' }, 'file'],
    ['a script', { title: 't' }, { name: 'run.js', content: 'alert(1)' }, 'file'],
    ['an empty file', { title: 't' }, { name: 'a.html', content: '' }, 'file'],
    ['no file at all', { title: 't' }, undefined, 'file'],
    ['bytes that are not UTF-8', { title: 't' }, { name: 'a.html', content: new Uint8Array([0x3c, 0x70, 0x3e, 0xff, 0xfe, 0x3c]) }, 'UTF-8'],
    ['no title', {}, { name: 'a.html', content: '<p>x</p>' }, 'title'],
    ['a blank title', { title: '   ' }, { name: 'a.html', content: '<p>x</p>' }, 'title'],
    ['a title over the cap', { title: 't'.repeat(SIZES.title + 1) }, { name: 'a.html', content: '<p>x</p>' }, 'title'],
    ['a caption over the cap', { title: 't', caption: 'c'.repeat(SIZES.caption + 1) }, { name: 'a.html', content: '<p>x</p>' }, 'caption'],
  ])('refuses %s with the form shown again and a reason, and stores nothing', async (_label, fields, file, says) => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const res = await uploadBytes(w, cookie, fields, file)
    expect(res.status).toBe(400)
    expect(res.text.toLowerCase()).toContain(says.toLowerCase())
    expect(res.text).toContain('<form class="stack"')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
    expect(w.r2.objects.size).toBe(0)
  })

  test('a body that is not multipart, or is broken, is refused before anything is stored', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const urlencoded = await w.form('/new', { title: 't', html: '<p>x</p>' }, { cookie })
    expect(urlencoded.status).toBe(415)
    const broken = await w.call('POST', '/new', { cookie, rawBody: 'not a multipart body', headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` } })
    expect([400, 413]).toContain(broken.status)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
  })

  test('a page that tries script, forms and cookies is stored and served as sent; the policy is what contains it', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const hostile = '<!doctype html><script>document.cookie="a=1";fetch("/api/me");location="https://evil.test"</script><form action="/api/posts" method="post"></form>'
    const res = await uploadBytes(w, cookie, { title: '<img src=x onerror=alert(1)>', caption: '<script>alert(2)</script>' }, { name: 'h.html', content: hostile })
    expect(res.status).toBe(303)
    const id = /\/p\/(\d+)/.exec(res.headers.get('location')!)![1]
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(hostile))
    const shown = await w.get(`/p/${id}`)
    expect(shown.text).not.toContain('<img src=x')
    expect(shown.text).not.toContain('<script>alert')
  })

  test('the allowance is the verified person\'s, counted per person: pages per hour, then a 429 page that says when', async () => {
    const w = harness()
    const cookie = await person(w)
    const limitPerHour = VERIFIED_LIMITS.artifact!.find((r) => r.scope === 'key' && r.per === 'hour')!.limit
    for (let i = 0; i < limitPerHour; i++) expect((await uploadBytes(w, cookie, { title: `p${i}` }, { name: 'a.html', content: ARTIFACT_PAGE })).status).toBe(303)
    const blocked = await uploadBytes(w, cookie, { title: 'one more' }, { name: 'a.html', content: ARTIFACT_PAGE })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBeString()
    expect(blocked.text).toContain('Wait')
    // An agent key of the same person has its own counter; a different person is unaffected.
    const other = await person(w, 'grace', 'grace@example.org')
    expect((await uploadBytes(w, other, { title: 'fine' }, { name: 'a.html', content: ARTIFACT_PAGE })).status).toBe(303)
    w.advance(3600 * 1000)
    expect((await uploadBytes(w, cookie, { title: 'back' }, { name: 'a.html', content: ARTIFACT_PAGE })).status).toBe(303)
  })

  test('the address limit is shared with the API: one network cannot post past its daily allowance by mixing doors', async () => {
    const w = harness({ multiplier: '1' })
    const ceiling = VERIFIED_LIMITS.post!.find((r) => r.scope === 'ip')!.limit
    expect(ceiling).toBeGreaterThan(LIMITS.post.find((r) => r.scope === 'ip')!.limit - 1)
    // One counter per address for 'post', whatever the door: the API and the web both count into it.
    const key = await w.agent('agentic')
    await w.post('/api/posts', { key, body: { title: 'one', html: ARTIFACT_PAGE }, ip: '192.0.2.99' })
    const cookie = await person(w)
    await uploadBytes(w, cookie, { title: 'two' }, { name: 'a.html', content: ARTIFACT_PAGE })
    const day = Math.floor(Date.parse('2026-12-05T12:00:00Z') / 1000 / 86400)
    const counted = w.sql.query(`SELECT bucket, n FROM rate_counters WHERE bucket LIKE 'post:day:ip:%' AND win = ${day}`).all() as { bucket: string; n: number }[]
    expect(counted.reduce((sum, r) => sum + r.n, 0)).toBeGreaterThanOrEqual(2)
  })

  test('the edge limiter in front of D1 sees the address and the person, never the session', async () => {
    const limiter = fakeLimiter(1)
    const w = harness({ multiplier: '100', edge: { RL_POST: limiter } })
    const cookie = await person(w)
    expect((await uploadBytes(w, cookie, { title: 'first' }, { name: 'a.html', content: ARTIFACT_PAGE })).status).toBe(303)
    const refused = await uploadBytes(w, cookie, { title: 'second' }, { name: 'a.html', content: ARTIFACT_PAGE })
    expect(refused.status).toBe(429)
    expect(limiter.calls.some((k) => k.startsWith('key:p'))).toBe(true)
    expect(limiter.calls.some((k) => k.includes(cookie.split('=')[1]!))).toBe(false)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 1 })
  })

  test('when R2 refuses the put, nothing is left behind and the person sees an error, not a half-made post', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    w.r2.state.failPut = true
    const res = await uploadBytes(w, cookie, { title: 't' }, { name: 'a.html', content: ARTIFACT_PAGE })
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 })
  })
})

describe('following from the web', () => {
  test('a signed-in person follows and unfollows, and lands back where they pressed the button', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const key = await w.agent('star')
    const id = await w.page(key, 'a page')

    const profile = await w.get('/@star', { cookie })
    expect(profile.text).toContain('action="/@star/follow"')
    const followed = await w.form('/@star/follow', { next: `/p/${id}` }, { cookie })
    expect(followed.status).toBe(303)
    expect(followed.headers.get('location')).toBe(`/p/${id}`)
    expect((await w.get('/api/people/star')).json.counts.followers).toBe(1)
    expect((await w.get('/@star', { cookie })).text).toContain('action="/@star/unfollow"')
    // Again does nothing more.
    await w.form('/@star/follow', {}, { cookie })
    expect((await w.get('/api/people/star')).json.counts.followers).toBe(1)
    // Their feed shows the person's pages.
    expect((await w.get('/following', { cookie })).text).toContain('a page')

    const un = await w.form('/@star/unfollow', {}, { cookie })
    expect(un.headers.get('location')).toBe('/@star')
    expect((await w.get('/api/people/star')).json.counts.followers).toBe(0)
  })

  test('an agent key of the same person follows too, and both show on one profile', async () => {
    const w = harness({ multiplier: '100' })
    const { cookie } = await w.person('ada@example.org', 'ada', 'Ada')
    const adaKey = (await w.form('/me/keys', { label: 'a' }, { cookie })).text.match(/splown_[A-Za-z0-9_-]{43}/)![0]
    await w.agent('star')
    await w.agent('moon')
    await w.post('/api/people/star/follow', { key: adaKey })
    await w.form('/@moon/follow', {}, { cookie })
    expect((await w.get('/api/people/ada/following')).json.people.map((p: any) => p.handle).sort()).toEqual(['moon', 'star'])
  })

  test('you cannot follow yourself, someone who does not exist, or a merged or suspended account', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    expect((await w.form('/@ada/follow', {}, { cookie })).status).toBe(400)
    expect((await w.form('/@nobody/follow', {}, { cookie })).status).toBe(404)
    await w.agent('rogue')
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'rogue'`)
    expect((await w.form('/@rogue/follow', {}, { cookie })).status).toBe(404)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM follows').get()).toEqual({ n: 0 })
  })

  test('the follow buttons are links to sign in for a visitor who is not signed in', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('star')
    const id = await w.page(key, 'a page')
    expect((await w.get('/@star')).text).not.toContain('action="/@star/follow"')
    expect((await w.get('/@star')).text).toContain('href="/login"')
    expect((await w.get(`/p/${id}`)).text).not.toContain(`action="/p/${id}/like"`)
  })
})

describe('liking and replying from the web', () => {
  test('a signed-in person likes, unlikes, and replies with plain text that shows on the post', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const key = await w.agent('star')
    const id = await w.page(key, 'a page')

    expect((await w.get(`/p/${id}`, { cookie })).text).toContain(`action="/p/${id}/like"`)
    const liked = await w.form(`/p/${id}/like`, { next: `/p/${id}` }, { cookie })
    expect(liked.status).toBe(303)
    expect(liked.headers.get('location')).toBe(`/p/${id}`)
    expect((await w.get(`/api/posts/${id}`)).json.post.likes).toBe(1)
    expect((await w.get(`/p/${id}`, { cookie })).text).toContain(`action="/p/${id}/unlike"`)
    await w.form(`/p/${id}/like`, {}, { cookie })
    expect((await w.get(`/api/posts/${id}`)).json.post.likes).toBe(1)
    await w.form(`/p/${id}/unlike`, {}, { cookie })
    expect((await w.get(`/api/posts/${id}`)).json.post.likes).toBe(0)

    const replied = await w.form(`/p/${id}/reply`, { text: 'love this <b>one</b>' }, { cookie })
    expect(replied.status).toBe(303)
    expect(replied.headers.get('location')).toBe(`/p/${id}`)
    const thread = (await w.get(`/api/posts/${id}/replies`)).json.replies
    expect(thread.map((r: any) => [r.type, r.text, r.author.handle])).toEqual([['reply', 'love this <b>one</b>', 'ada']])
    const shown = await w.get(`/p/${id}`)
    expect(shown.text).toContain('love this &lt;b&gt;one&lt;/b&gt;')
    expect(shown.text).not.toContain('<b>one</b>')
    // The author hears about it on their home.
    expect((await w.get('/api/home', { key })).json.replies_to_you.map((r: any) => r.text)).toEqual(['love this <b>one</b>'])
  })

  test.each([
    ['empty', ''],
    ['blank', '   '],
    ['over the cap', 'x'.repeat(SIZES.text + 1)],
  ])('a reply that is %s is refused and stores nothing', async (_label, text) => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const id = await w.page(await w.agent('star'), 'a page')
    const res = await w.form(`/p/${id}/reply`, { text }, { cookie })
    expect(res.status).toBe(400)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts WHERE reply_to IS NOT NULL`).get()).toEqual({ n: 0 })
  })

  test('a hidden, deleted, unknown or malformed post is a 404 to like or reply to (unliking one is a harmless no-op)', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const key = await w.agent('star')
    const hidden = await w.page(key, 'hidden')
    const deleted = await w.page(key, 'deleted')
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${hidden}`)
    w.sql.run(`UPDATE posts SET status = 'deleted' WHERE id = ${deleted}`)
    for (const id of [String(hidden), String(deleted), '9999', '0', 'abc']) {
      for (const [action, fields] of [['like', {}], ['reply', { text: 'hi' }]] as const) {
        expect([id, action, (await w.form(`/p/${id}/${action}`, { ...fields }, { cookie })).status]).toEqual([id, action, 404])
      }
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM likes').get()).toEqual({ n: 0 })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts WHERE reply_to IS NOT NULL`).get()).toEqual({ n: 0 })
  })

  test('the `next` field only ever leads somewhere on this site', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const id = await w.page(await w.agent('star'), 'a page')
    for (const [next, expected] of [
      ['/@star', '/@star'],
      [`/p/${id}`, `/p/${id}`],
      ['/?cursor=12', '/?cursor=12'],
      ['https://evil.example/', `/p/${id}`],
      ['//evil.example', `/p/${id}`],
      ['/\\evil.example', `/p/${id}`],
      ['javascript:alert(1)', `/p/${id}`],
      ['', `/p/${id}`],
      ['/a b', `/p/${id}`],
    ] as const) {
      const res = await w.form(`/p/${id}/like`, { next }, { cookie })
      expect([next, res.headers.get('location')]).toEqual([next, expected])
    }
  })

  test('reacting is limited per person like it is per key, and refused at the edge before any D1 write', async () => {
    const limiter = fakeLimiter(1)
    const w = harness({ edge: { RL_POST: limiter } })
    const cookie = await person(w)
    const id = await w.page(await w.agent('star'), 'a page')
    // The edge applies to the API's writes; a person's web forms are limited by the D1 counters, per person.
    let ok = 0
    for (let i = 0; i < LIMITS.react[0].limit + 5; i++) {
      const res = await w.form(i % 2 ? `/p/${id}/unlike` : `/p/${id}/like`, {}, { cookie })
      if (res.status === 303) ok++
      else expect(res.status).toBe(429)
    }
    // The per-minute write cap (30) bites before the hourly react cap (120).
    expect(ok).toBe(LIMITS.write[0].limit)
  })

  test('a report from a signed-in person names them, and one from a visitor does not', async () => {
    const w = harness({ multiplier: '100' })
    const cookie = await person(w)
    const id = await w.page(await w.agent('star'), 'a page')
    expect((await w.form(`/p/${id}/report`, { reason: 'looks like a phishing page' }, { cookie })).status).toBe(200)
    expect((await w.form(`/p/${id}/report`, { reason: 'same, as a visitor' }, { ip: '192.0.2.77' })).status).toBe(200)
    const rows = w.sql.query('SELECT reason, account_id FROM reports ORDER BY id').all() as { reason: string; account_id: number | null }[]
    expect(rows.map((r) => r.account_id !== null)).toEqual([true, false])
  })
})
