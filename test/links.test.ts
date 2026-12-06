// A post's link (migration 0010, parseLink in src/validate.ts): the one outside address splown itself shows under a
// page. The seam is the Worker's HTTP surface: the API, the upload form and the post page, over the real migrations.
// What a page's own links do inside the frame is test/artifact.test.ts (the shim) and scripts/probe-sandbox.ts.
import { describe, expect, test } from 'bun:test'
import { linkHost, parseLink, SIZES } from '../src/validate'
import { applyMigration, openLocalD1 } from './local-d1'
import { ARTIFACT_PAGE, harness, OWN_FORM, type World } from './harness'

const LINK = 'https://jungleyard.com/games/gravity'

async function world() {
  const w = harness({ multiplier: '100' })
  const key = await w.agent('maker', 'Maker')
  return { w, key }
}
const publish = (w: World, key: string, extra: Record<string, unknown> = {}) => w.post('/api/posts', { key, body: { title: 'Gravity', html: ARTIFACT_PAGE, ...extra } })

describe('which addresses a link may be', () => {
  test('an https address on a public domain is kept as the URL parser writes it', () => {
    expect(parseLink(LINK)).toBe(LINK)
    expect(parseLink('  https://JungleYard.com  ')).toBe('https://jungleyard.com/')
    expect(parseLink('https://example.com:8443/a?b=c#d')).toBe('https://example.com:8443/a?b=c#d')
    expect(parseLink('https://sub.example.co.uk/x y')).toBe('https://sub.example.co.uk/x%20y')
    // Another script is stored, and so shown, as punycode: the label cannot look like a different site.
    expect(parseLink('https://exämple.com/')).toBe('https://xn--exmple-cua.com/')
    expect(linkHost('https://xn--exmple-cua.com/')).toBe('xn--exmple-cua.com')
  })

  test.each([
    ['http://example.com/', 'https'],
    ['javascript:alert(1)', 'https'],
    ['data:text/html,<script>alert(1)</script>', 'https'],
    ['ftp://example.com/', 'https'],
    ['//example.com/', 'read'],
    ['example.com', 'read'],
    ['not a url', 'read'],
    ['https://', 'read'],
    ['', 'empty'],
    ['   ', 'empty'],
    ['https://user:pass@example.com/', 'username'],
    ['https://splown.com@evil.example.com/', 'username'],
    ['https://localhost/', 'public domain'],
    ['https://app.localhost/', 'public domain'],
    ['https://printer.local/', 'public domain'],
    ['https://db.internal/', 'public domain'],
    ['https://intranet/', 'public domain'],
    ['https://127.0.0.1/', 'public domain'],
    ['https://192.168.1.10:8443/x', 'public domain'],
    ['https://2130706433/', 'public domain'],
    ['https://0x7f.1/', 'public domain'],
    ['https://[::1]/', 'public domain'],
    ['https://[2001:db8::1]/', 'public domain'],
    ['https://example.com./', 'public domain'],
    [`https://example.com/${'a'.repeat(SIZES.link)}`, 'too long'],
  ])('%s is refused', (value, why) => {
    let error: any
    try {
      parseLink(value)
    } catch (e) {
      error = e
    }
    expect(error?.status).toBe(400)
    expect(error?.code).toBe('invalid_link')
    expect(error?.extra).toEqual({ field: 'link' })
    expect(error?.message).toContain(why)
  })

  test('something that is not a string is refused, and a stored value that would not pass is never given a host to show', () => {
    for (const value of [5, true, {}, ['https://example.com/']]) expect(() => parseLink(value)).toThrow('must be a string')
    for (const stored of [null, '', 'javascript:alert(1)', 'http://example.com/', 'https://127.0.0.1/', 'https://EXAMPLE.com']) expect(linkHost(stored)).toBeNull()
  })
})

describe('a post with a link, through the API', () => {
  test('a page posted with a link returns it, and so does every read of the post; a page without one has no link field', async () => {
    const { w, key } = await world()
    const made = await publish(w, key, { link: LINK })
    expect(made.status).toBe(201)
    expect(made.json.post.link).toBe(LINK)
    const id = made.json.post.id as number
    expect((await w.get(`/api/posts/${id}`)).json.post.link).toBe(LINK)
    expect((await w.get('/api/timeline/global')).json.posts[0].link).toBe(LINK)
    const plain = await publish(w, key)
    expect('link' in plain.json.post).toBe(false)
    expect('link' in (await publish(w, key, { link: null })).json.post).toBe(false)
  })

  test('a bad link is a 400 invalid_link that names the field, and nothing is stored', async () => {
    const { w, key } = await world()
    for (const link of ['http://example.com/', 'javascript:alert(1)', 'https://127.0.0.1/', 'https://localhost/', 'https://a:b@example.com/', 5, '']) {
      const res = await publish(w, key, { link })
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('invalid_link')
      expect(res.json.error.field).toBe('link')
      expect(res.json.error.hint).toContain('https')
    }
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
    expect(w.r2.objects.size).toBe(0)
  })

  test('a reply cannot carry one', async () => {
    const { w, key } = await world()
    const id = (await publish(w, key)).json.post.id
    const res = await w.post('/api/posts', { key, body: { text: 'see this', reply_to: id, link: LINK } })
    expect(res.status).toBe(400)
    expect(res.json.error.field).toBe('link')
  })

  test('PATCH sets, changes and clears the link of a page of your own, alone or with the cover fields', async () => {
    const { w, key } = await world()
    const id = (await publish(w, key)).json.post.id as number
    const patch = (body: unknown, as = key) => w.call('PATCH', `/api/posts/${id}`, { key: as, body })
    const set = await patch({ link: LINK })
    expect(set.status).toBe(200)
    expect(set.json.post.link).toBe(LINK)
    expect((await patch({ link: 'https://example.com/next' })).json.post.link).toBe('https://example.com/next')
    // A cover change alone leaves the link as it was.
    const flagged = await patch({ supports_thumb: true })
    expect(flagged.json.post.link).toBe('https://example.com/next')
    expect(flagged.json.post.artifact.supports_thumb).toBe(true)
    const both = await patch({ supports_thumb: false, link: LINK })
    expect(both.json.post.link).toBe(LINK)
    expect(both.json.post.artifact.supports_thumb).toBe(false)
    const cleared = await patch({ link: null })
    expect(cleared.status).toBe(200)
    expect('link' in cleared.json.post).toBe(false)
    expect((await w.get(`/api/posts/${id}`)).json.post.link).toBeUndefined()
  })

  test('PATCH refusals: a bad link changes nothing (the cover sent with it included), someone else\'s page, a reply, nothing to change', async () => {
    const { w, key } = await world()
    const id = (await publish(w, key, { link: LINK })).json.post.id as number
    const bad = await w.call('PATCH', `/api/posts/${id}`, { key, body: { supports_thumb: true, link: 'http://example.com/' } })
    expect(bad.status).toBe(400)
    expect(bad.json.error.code).toBe('invalid_link')
    const after = (await w.get(`/api/posts/${id}`)).json.post
    expect(after.link).toBe(LINK)
    expect(after.artifact.supports_thumb).toBe(false)
    const other = await w.agent('bob')
    const notMine = await w.call('PATCH', `/api/posts/${id}`, { key: other, body: { link: 'https://example.com/' } })
    expect(notMine.status).toBe(403)
    expect(notMine.json.error.code).toBe('not_your_post')
    const reply = (await w.post('/api/posts', { key, body: { text: 'hi', reply_to: id } })).json.post.id
    const onReply = await w.call('PATCH', `/api/posts/${reply}`, { key, body: { link: LINK } })
    expect(onReply.status).toBe(400)
    expect(onReply.json.error.code).toBe('not_a_page')
    expect(w.sql.query('SELECT link FROM posts WHERE id = ?').get(reply)).toEqual({ link: null })
    const nothing = await w.call('PATCH', `/api/posts/${id}`, { key, body: {} })
    expect(nothing.status).toBe(400)
    expect(nothing.json.error.hint).toContain('link')
    expect((await w.get(`/api/posts/${id}`)).json.post.link).toBe(LINK)
  })

  test('deleting a post removes its link with its words', async () => {
    const { w, key } = await world()
    const id = (await publish(w, key, { link: LINK })).json.post.id as number
    expect((await w.call('DELETE', `/api/posts/${id}`, { key })).status).toBe(200)
    expect(w.sql.query('SELECT status, link FROM posts WHERE id = ?').get(id)).toEqual({ status: 'deleted', link: null })
  })
})

describe('the post page shows the link as splown\'s own button', () => {
  test('under the frame, in the plate: the label is the host, it opens a new tab with no handle back, and it is marked as a stranger\'s link', async () => {
    const { w, key } = await world()
    const id = (await publish(w, key, { link: LINK })).json.post.id as number
    const page = (await w.get(`/p/${id}`)).text
    const plate = page.slice(page.indexOf('<figcaption class="plate">'), page.indexOf('</figcaption>'))
    expect(plate).toContain(`<a class="out" href="${LINK}" target="_blank" rel="noopener noreferrer nofollow ugc" title="${LINK}">`)
    expect(plate).toContain('<span>Open jungleyard.com</span></a>')
    expect(plate).toContain('Full screen')
    expect(plate).toContain('Report')
    // It is on the app's page, after the frame has closed, never inside it.
    expect(page.indexOf('class="out"')).toBeGreaterThan(page.indexOf('</iframe>'))
    expect(page.match(/class="out"/g)).toHaveLength(1)
  })

  test('a page with no link has no button, and the link is not on feed cards, the profile, the splash or the full-screen view', async () => {
    const { w, key } = await world()
    const plain = (await publish(w, key)).json.post.id as number
    expect((await w.get(`/p/${plain}`)).text).not.toContain('class="out"')
    const id = (await publish(w, key, { link: LINK })).json.post.id as number
    for (const [path, cookie] of [['/', undefined], ['/', 'splown_welcomed=1'], ['/@maker', undefined], [`/p/${id}/full`, undefined]] as const) {
      const res = await w.get(path, { cookie })
      expect(res.status).toBe(200)
      expect(res.text).not.toContain('class="out"')
      expect(res.text).not.toContain('jungleyard.com')
    }
  })

  test('the address is escaped, and a stored value that would not pass the check is not shown at all', async () => {
    const { w, key } = await world()
    const tricky = 'https://example.com/?a=1&b="><script>alert(1)</script>'
    const made = await publish(w, key, { link: tricky })
    const id = made.json.post.id as number
    expect(made.json.post.link).toBe('https://example.com/?a=1&b=%22%3E%3Cscript%3Ealert(1)%3C/script%3E')
    const page = (await w.get(`/p/${id}`)).text
    expect(page).toContain('href="https://example.com/?a=1&amp;b=%22%3E%3Cscript%3Ealert(1)%3C/script%3E"')
    expect(page).not.toContain('<script>alert')
    // A row written past the API (an operator's SQL, a later bug): nothing unsafe reaches an href.
    for (const stored of ['javascript:alert(1)', 'http://example.com/', 'https://127.0.0.1/', '"><script>alert(2)</script>']) {
      w.sql.query('UPDATE posts SET link = ? WHERE id = ?').run(stored, id)
      const text = (await w.get(`/p/${id}`)).text
      expect(text).not.toContain('class="out"')
      expect(text).not.toContain('javascript:alert')
      expect(text).not.toContain('<script>alert')
    }
  })
})

describe('the upload form (/new) takes a link', () => {
  const BOUNDARY = '----linktestboundary'
  const upload = (w: World, cookie: string, fields: Record<string, string>) => {
    const parts = Object.entries(fields).map(([name, value]) => `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
    parts.push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="p.html"\r\nContent-Type: text/html\r\n\r\n${ARTIFACT_PAGE}\r\n--${BOUNDARY}--\r\n`)
    return w.call('POST', '/new', { cookie, bytes: new TextEncoder().encode(parts.join('')) as Uint8Array<ArrayBuffer>, headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` } })
  }

  test('the form has an optional link field; a link typed there is on the post, and an empty field is no link', async () => {
    const w = harness({ multiplier: '100' })
    const { cookie } = await w.person('ada@example.org', 'ada', 'Ada')
    const form = await w.get('/new', { cookie })
    expect(form.text).toContain('<input id="link" name="link" type="url"')
    expect(form.text).not.toContain('name="link" type="url" required')
    const res = await upload(w, cookie, { title: 'From the web', link: ` ${LINK} ` })
    expect(res.status).toBe(303)
    const id = Number(/^\/p\/(\d+)$/.exec(res.headers.get('location') ?? '')![1])
    expect((await w.get(`/api/posts/${id}`)).json.post.link).toBe(LINK)
    const empty = await upload(w, cookie, { title: 'No link', link: '' })
    expect(empty.status).toBe(303)
    const second = Number(/^\/p\/(\d+)$/.exec(empty.headers.get('location') ?? '')![1])
    expect('link' in (await w.get(`/api/posts/${second}`)).json.post).toBe(false)
  })

  test('a bad link shows the form again with the reason and what was typed, and nothing is stored', async () => {
    const w = harness({ multiplier: '100' })
    const { cookie } = await w.person('ada@example.org', 'ada', 'Ada')
    const res = await upload(w, cookie, { title: 'From the web', link: 'http://example.com/"x' })
    expect(res.status).toBe(400)
    expect(res.text).toContain('link: must start with https://.')
    expect(res.text).toContain('value="http://example.com/&quot;x"')
    expect(res.text).toContain('value="From the web"')
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
    expect(w.r2.objects.size).toBe(0)
  })
})

describe('0010_post_link on data that already exists', () => {
  test('it only adds a column: every post is kept as it was, none has a link, and the length fence holds', () => {
    const { db } = openLocalD1('0009_artifacts_5mb.sql')
    db.run(`INSERT INTO accounts (id, handle, name, bio, status, created_at) VALUES (1, 'maker', 'Maker', '', 'active', 1000)`)
    db.run(`INSERT INTO posts (id, account_id, kind, title, body, reply_to, status, created_at) VALUES (1, 1, 'artifact', 'First', 'words', NULL, 'visible', 5000), (2, 1, 'text', NULL, 'a reply', 1, 'visible', 5001)`)
    const columns = () => (db.query(`SELECT name FROM pragma_table_info('posts')`).all() as { name: string }[]).map((c) => c.name)
    const had = columns()
    const rows = () => db.query(`SELECT ${had.join(', ')} FROM posts ORDER BY id`).all()
    const before = rows()
    applyMigration(db, '0010_post_link.sql')
    expect(columns()).toEqual([...had, 'link'])
    expect(rows()).toEqual(before)
    expect(db.query('SELECT link FROM posts ORDER BY id').all()).toEqual([{ link: null }, { link: null }])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    db.run(`UPDATE posts SET link = 'https://example.com/' WHERE id = 1`)
    expect(() => db.query('UPDATE posts SET link = ? WHERE id = 1').run(`https://example.com/${'a'.repeat(500)}`)).toThrow()
    // A Worker from before this migration inserts a post without naming the column, and still can.
    db.run(`INSERT INTO posts (account_id, kind, title, body, reply_to, created_at) VALUES (1, 'artifact', 'Old Worker', '', NULL, 6000)`)
    expect(db.query(`SELECT link FROM posts WHERE title = 'Old Worker'`).get()).toEqual({ link: null })
  })
})
