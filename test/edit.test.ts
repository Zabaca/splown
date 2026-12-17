// Editing a page of your own (migration 0016, ADR 0020): its title, its caption and the page itself, through the API
// (PATCH /api/posts/<id>), the MCP tool edit_page and the person's own form on the web. The seam is the Worker's HTTP
// surface over the real migrations and a fake R2 bucket, as in the other tests. What an edit must never do: change a
// post's number, address, likes, replies or posting time, tell anyone, or leave the old page served.
import { describe, expect, test } from 'bun:test'
import { withFrameShim } from '../src/artifact-shim'
import { sha256Hex } from '../src/crypto'
import { LIMITS } from '../src/limits'
import { SIZES } from '../src/validate'
import { applyMigration, openLocalD1 } from './local-d1'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN, OWN_FORM, T0, type World } from './harness'

const NEW_PAGE = '<!doctype html><html><body><h1>Version two</h1><script>document.title = "two"</script></body></html>'
const SANDBOX = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox'
const bytesOf = (s: string) => new TextEncoder().encode(s).length

async function world() {
  const w = harness({ multiplier: '100' })
  const ada = await w.claimed('ada', 'ada@example.org')
  const bob = await w.claimed('bob', 'bob@example.org')
  return { w, ada, bob }
}

const patch = (w: World, key: string | undefined, id: number | string, body: unknown) => w.call('PATCH', `/api/posts/${id}`, { key, body })
const row = (w: World, id: number) => w.sql.query(`SELECT p.title, p.body, p.edited_at, p.created_at, p.status, a.r2_key, a.bytes, a.sha256 FROM posts p JOIN artifacts a ON a.post_id = p.id WHERE p.id = ?`).get(id) as {
  title: string
  body: string
  edited_at: number | null
  created_at: number
  status: string
  r2_key: string
  bytes: number
  sha256: string
}
const pages = (w: World) => [...w.r2.objects.keys()].filter((k) => k.startsWith('artifacts/'))
const notices = (w: World) => (w.sql.query('SELECT COUNT(*) AS n FROM notifications').get() as { n: number }).n

describe('editing a page through the API', () => {
  test('the owner changes the title, the caption and the page; the post keeps its number, address, likes, replies and posting time', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key, 'Old title', { caption: 'old words' })
    expect((await w.post(`/api/posts/${id}/like`, { key: bob.key })).status).toBe(200)
    expect((await w.post('/api/posts', { key: bob.key, body: { text: 'nice', reply_to: id } })).status).toBe(201)
    const before = (await w.get(`/api/posts/${id}`)).json.post
    expect(before).toMatchObject({ title: 'Old title', caption: 'old words', likes: 1, replies: 1 })
    expect('edited_at' in before).toBe(false)

    w.advance(90_000)
    const res = await patch(w, ada.key, id, { title: 'New title', caption: 'new words', html: NEW_PAGE })
    expect(res.status).toBe(200)
    expect(res.json.post).toMatchObject({
      id,
      type: 'artifact',
      title: 'New title',
      caption: 'new words',
      page_url: before.page_url,
      created_at: before.created_at,
      likes: 1,
      replies: 1,
      edited_at: new Date(T0 + 90_000).toISOString(),
      artifact: { raw_url: before.artifact.raw_url, bytes: bytesOf(NEW_PAGE) },
    })
    // Every read says the same.
    for (const read of [(await w.get(`/api/posts/${id}`)).json.post, (await w.get('/api/timeline/global')).json.posts[0], (await w.get('/api/people/ada/posts')).json.posts[0]]) {
      expect(read).toMatchObject({ id, title: 'New title', caption: 'new words', edited_at: new Date(T0 + 90_000).toISOString() })
    }
    // The replies and the like are the same rows.
    expect((await w.get(`/api/posts/${id}/replies`)).json.replies).toHaveLength(1)
  })

  test('the new page is what the artifact host serves under the same sandbox; the stored bytes are the author\'s alone and the old object is gone', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Page')
    const old = row(w, id)
    expect((await patch(w, ada.key, id, { html: NEW_PAGE })).status).toBe(200)
    const now = row(w, id)
    expect(now.r2_key).not.toBe(old.r2_key)
    expect(now.bytes).toBe(bytesOf(NEW_PAGE))
    expect(now.sha256).toBe(await sha256Hex(NEW_PAGE))
    expect(pages(w)).toEqual([now.r2_key])
    expect(w.r2.objects.get(now.r2_key)?.text).toBe(NEW_PAGE)
    expect(w.r2.objects.get(now.r2_key)?.contentType).toContain('text/html')
    const raw = await w.artifact(`/a/${id}`)
    expect(raw.status).toBe(200)
    expect(raw.text).toBe(withFrameShim(NEW_PAGE))
    expect(raw.text).not.toContain('<canvas')
    expect(raw.headers.get('content-security-policy')).toBe(SANDBOX)
    expect(raw.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    // A browser address with a version on it is the same page.
    const versioned = await w.artifact(`/a/${id}?v=${T0}`)
    expect(versioned.text).toBe(raw.text)
    expect((await w.artifact(`/a/${id}?thumb&v=${T0}`)).status).toBe(200)
  })

  test('an edit tells nobody: no mail to followers, no activity, and the page is not announced again', async () => {
    const { w, ada, bob } = await world()
    expect((await w.post('/api/people/ada/follow', { key: bob.key })).status).toBe(200)
    const id = await w.page(ada.key, 'Dots')
    // Posting did mail the follower, so the setup is one that would mail.
    const posted = w.mail.filter((m) => m.html !== undefined && m.to === 'bob@example.org')
    expect(posted.length).toBe(1)
    const mailed = w.mail.length
    const noticed = notices(w)
    const totals = w.sql.query(`SELECT name, count FROM daily_totals ORDER BY name`).all()
    expect((await patch(w, ada.key, id, { title: 'Dots, better', caption: 'now with more', html: NEW_PAGE })).status).toBe(200)
    expect(w.mail.length).toBe(mailed)
    expect(notices(w)).toBe(noticed)
    expect(w.sql.query(`SELECT name, count FROM daily_totals ORDER BY name`).all()).toEqual(totals)
    expect((await w.get('/api/notifications', { key: bob.key })).json.notifications).toHaveLength(0)
  })

  test('title or caption alone, the text alias, and an emptied caption; the page is not touched unless it is sent', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'First', { caption: 'words' })
    const stored = row(w, id).r2_key
    const puts = w.r2.state.puts
    expect((await patch(w, ada.key, id, { title: '  Second  ' })).json.post).toMatchObject({ title: 'Second', caption: 'words' })
    expect((await patch(w, ada.key, id, { text: 'via the alias' })).json.post).toMatchObject({ title: 'Second', caption: 'via the alias' })
    expect('caption' in (await patch(w, ada.key, id, { caption: null })).json.post).toBe(false)
    expect((await patch(w, ada.key, id, { caption: 'again' })).json.post.caption).toBe('again')
    expect('caption' in (await patch(w, ada.key, id, { caption: '   ' })).json.post).toBe(false)
    expect(row(w, id).r2_key).toBe(stored)
    expect(w.r2.state.puts).toBe(puts)
    expect(row(w, id).edited_at).toBe(T0)
  })

  test('sending what is already there is not an edit: no mark, no new object', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Same', { caption: 'words' })
    const stored = row(w, id)
    const puts = w.r2.state.puts
    w.advance(5_000)
    const res = await patch(w, ada.key, id, { title: 'Same', caption: 'words', html: ARTIFACT_PAGE })
    expect(res.status).toBe(200)
    expect('edited_at' in res.json.post).toBe(false)
    expect(row(w, id)).toEqual(stored)
    expect(w.r2.state.puts).toBe(puts)
  })

  test('an edit may come with a cover, a link or a visibility change in the same request', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'All at once')
    const res = await patch(w, ada.key, id, { title: 'Changed', html: NEW_PAGE, link: 'https://example.com/play', supports_thumb: true, visibility: 'unlisted' })
    expect(res.status).toBe(200)
    expect(res.json.post).toMatchObject({ title: 'Changed', visibility: 'unlisted', link: 'https://example.com/play', artifact: { supports_thumb: true } })
    // The number stopped opening it and the unlisted address did, with the new page.
    const address = res.json.post.id as string
    expect(typeof address).toBe('string')
    expect((await w.artifact(`/a/${address}`)).text).toBe(withFrameShim(NEW_PAGE))
  })

  test('only the post\'s person: someone else gets 403 not_your_post, no key 401, and nothing changes', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key, 'Mine', { caption: 'words' })
    const before = row(w, id)
    const body = { title: 'Taken over', caption: 'hacked', html: NEW_PAGE }
    const other = await patch(w, bob.key, id, body)
    expect(other.status).toBe(403)
    expect(other.json.error.code).toBe('not_your_post')
    expect((await patch(w, undefined, id, body)).status).toBe(401)
    expect((await patch(w, `splown_${'x'.repeat(43)}`, id, body)).status).toBe(401)
    expect((await patch(w, ada.key, 99999, body)).status).toBe(404)
    expect(row(w, id)).toEqual(before)
    expect(pages(w)).toEqual([before.r2_key])
    expect((await w.get(`/api/posts/${id}`)).json.post.title).toBe('Mine')
  })

  test('an unlisted page is edited by its person by number or by address; a stranger reaches it only by the address, and is refused', async () => {
    const { w, ada, bob } = await world()
    const made = await w.post('/api/posts', { key: ada.key, body: { title: 'Secret', html: ARTIFACT_PAGE, visibility: 'unlisted' } })
    const address = made.json.post.id as string
    const number = Number((w.sql.query(`SELECT id FROM posts WHERE unlisted_key = ?`).get(address) as { id: number }).id)
    expect((await patch(w, ada.key, number, { title: 'By number' })).json.post.title).toBe('By number')
    expect((await patch(w, ada.key, address, { title: 'By address' })).json.post.title).toBe('By address')
    // A number that is an unlisted page's finds nothing for a stranger, as ever; the address finds it and is refused.
    expect((await patch(w, bob.key, number, { title: 'x' })).status).toBe(404)
    const stranger = await patch(w, bob.key, address, { title: 'x' })
    expect(stranger.status).toBe(403)
    expect(stranger.json.error.code).toBe('not_your_post')
    expect(row(w, number).title).toBe('By address')
  })

  test('a reply has no title, caption or page: not_a_page, and nothing is written', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key)
    const reply = (await w.post('/api/posts', { key: bob.key, body: { text: 'hi', reply_to: id } })).json.post.id as number
    const res = await patch(w, bob.key, reply, { title: 'x', html: NEW_PAGE })
    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('not_a_page')
    expect((w.sql.query(`SELECT body, edited_at FROM posts WHERE id = ?`).get(reply) as any)).toEqual({ body: 'hi', edited_at: null })
    expect(pages(w)).toHaveLength(1)
  })

  test('a deleted page cannot be edited; a page the operator hid keeps its words and its page until it is restored', async () => {
    const { w, ada } = await world()
    const gone = await w.page(ada.key, 'Gone')
    expect((await w.del(`/api/posts/${gone}`, { key: ada.key })).status).toBe(200)
    expect((await patch(w, ada.key, gone, { title: 'Back' })).status).toBe(404)
    expect(pages(w)).toHaveLength(0)

    const hidden = await w.page(ada.key, 'Hidden')
    const before = row(w, hidden)
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ?`, [hidden])
    const res = await patch(w, ada.key, hidden, { title: 'Sneaky', html: NEW_PAGE })
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('post_hidden')
    expect({ ...row(w, hidden), status: 'visible' }).toEqual(before)
    expect(pages(w)).toEqual([before.r2_key])
    // Its cover and link stay the person's to change, as before.
    expect((await patch(w, ada.key, hidden, { link: 'https://example.com/' })).status).toBe(200)
  })
})

describe('the rules of posting hold when a page is edited', () => {
  test('a page of exactly the limit is accepted and one byte over is refused with the old page left in place', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Big')
    const old = row(w, id)
    const head = '<!doctype html>'
    const over = await patch(w, ada.key, id, { title: 'Too big', html: head + 'a'.repeat(SIZES.html - head.length + 1) })
    expect(over.status).toBe(413)
    expect(over.json.error.code).toBe('artifact_too_large')
    expect(over.json.error.limit_bytes).toBe(SIZES.html)
    expect(row(w, id)).toEqual(old)
    expect(pages(w)).toEqual([old.r2_key])
    const exact = await patch(w, ada.key, id, { html: head + 'a'.repeat(SIZES.html - head.length) })
    expect(exact.status).toBe(200)
    expect(exact.json.post.artifact.bytes).toBe(SIZES.html)
    expect(pages(w)).toHaveLength(1)
  })

  test('size is counted in UTF-8 bytes, as for a new page', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key)
    const html = '<!doctype html>' + '\u00e9'.repeat(Math.floor((SIZES.html - 15) / 2) + 1)
    expect(bytesOf(html)).toBeGreaterThan(SIZES.html)
    expect((await patch(w, ada.key, id, { html })).status).toBe(413)
  })

  test('what is not a title, a caption or a page is a 400 that names the field, and nothing is written', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Keep', { caption: 'words' })
    const before = row(w, id)
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ title: '' }, 'title'],
      [{ title: '   ' }, 'title'],
      [{ title: null }, 'title'],
      [{ title: 5 }, 'title'],
      [{ title: 'x'.repeat(SIZES.title + 1) }, 'title'],
      [{ caption: 'x'.repeat(SIZES.caption + 1) }, 'caption'],
      [{ caption: 5 }, 'caption'],
      [{ text: 'a', caption: 'b' }, 'caption'],
      [{ html: '' }, 'html'],
      [{ html: '   \n' }, 'html'],
      [{ html: null }, 'html'],
      [{ html: 5 }, 'html'],
      [{ html: { a: 1 } }, 'html'],
      // Whatever else is sent beside a bad field is not written either.
      [{ html: '', title: 'Fine' }, 'html'],
      [{ title: 'x'.repeat(SIZES.title + 1), html: NEW_PAGE }, 'title'],
    ]
    for (const [body, field] of cases) {
      const res = await patch(w, ada.key, id, body)
      expect([res.status, res.json.error.code, res.json.error.field]).toEqual([400, 'invalid_field', field])
    }
    expect(row(w, id)).toEqual(before)
    expect(pages(w)).toEqual([before.r2_key])
  })

  test('a body with nothing to change is still a 400 that lists what can be sent, now including the title, caption and page', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key)
    const res = await patch(w, ada.key, id, {})
    expect(res.status).toBe(400)
    for (const word of ['title', 'caption', 'html', 'thumbnail', 'link', 'visibility']) expect(res.json.error.hint).toContain(word)
  })

  test('the page may hold script and any markup, as a new page may: the sandbox, not the bytes, is the wall, so a replaced page is served under the same policy and shim', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key)
    const hostile = '<!doctype html><script>window.top.location="https://evil.example";document.cookie="a=b"</script><iframe src="/"></iframe>'
    expect((await patch(w, ada.key, id, { html: hostile })).status).toBe(200)
    const raw = await w.artifact(`/a/${id}`)
    expect(raw.headers.get('content-security-policy')).toBe(SANDBOX)
    expect(raw.text).toBe(withFrameShim(hostile))
    // The app host never serves it.
    expect((await w.get(`/a/${id}`)).status).toBe(404)
  })
})

describe('an edit that fails leaves the post as it was', () => {
  test('R2 refuses the new page: the title sent with it is not written either', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Keep', { caption: 'words' })
    const before = row(w, id)
    w.r2.state.failPut = true
    const res = await patch(w, ada.key, id, { title: 'Lost', html: NEW_PAGE })
    expect(res.status).toBe(500)
    w.r2.state.failPut = false
    expect(row(w, id)).toEqual(before)
    expect(pages(w)).toEqual([before.r2_key])
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(ARTIFACT_PAGE))
  })

  test('the rows refuse the change after the put: the new object is deleted again and the old page and words stand', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Keep')
    const before = row(w, id)
    w.sql.run(`CREATE TRIGGER refuse_edit BEFORE UPDATE ON artifacts BEGIN SELECT RAISE(ABORT, 'refused'); END`)
    const res = await patch(w, ada.key, id, { title: 'Lost', html: NEW_PAGE })
    expect(res.status).toBe(500)
    w.sql.run(`DROP TRIGGER refuse_edit`)
    expect(row(w, id)).toEqual(before)
    expect(pages(w)).toEqual([before.r2_key])
  })

  test('a failed delete of the old object costs only an orphan: the edit stands and serves the new page', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Keep')
    const old = row(w, id).r2_key
    w.r2.state.failDelete = true
    expect((await patch(w, ada.key, id, { html: NEW_PAGE })).status).toBe(200)
    w.r2.state.failDelete = false
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(NEW_PAGE))
    expect(pages(w).sort()).toEqual([old, row(w, id).r2_key].sort())
  })

  test('a page that changed under the edit (another edit got there first) is not overwritten', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Keep')
    const before = row(w, id)
    // The row read says one object; by the time the swap runs another edit has moved it.
    let swapped = false
    const original = w.r2.bucket.put
    w.r2.bucket.put = async (key, value, options) => {
      await original(key, value, options)
      if (!swapped) {
        swapped = true
        w.sql.run(`UPDATE artifacts SET r2_key = 'artifacts/someone-elses' WHERE post_id = ?`, [id])
      }
    }
    const res = await patch(w, ada.key, id, { title: 'Late', html: NEW_PAGE })
    expect(res.status).toBe(409)
    expect(res.json.error.code).toBe('conflict')
    expect((w.sql.query(`SELECT title FROM posts WHERE id = ?`).get(id) as { title: string }).title).toBe(before.title)
    expect(w.r2.objects.has('artifacts/someone-elses')).toBe(false)
    expect([...w.r2.objects.keys()].filter((k) => k !== before.r2_key && k.startsWith('artifacts/'))).toEqual([])
  })
})

describe('an edit costs what a write costs, and a page replaced costs more', () => {
  test('edits are counted per key, and the 429 says which limit', async () => {
    const w = harness({ multiplier: '1' })
    const key = await w.agent('maker')
    const id = await w.page(key, 'Start')
    const allowed = LIMITS.edit.find((r) => r.scope === 'key' && r.per === 'hour')!.limit
    for (let i = 0; i < allowed; i++) expect((await patch(w, key, id, { title: `Edit ${i}` })).status).toBe(200)
    const blocked = await patch(w, key, id, { title: 'One too many' })
    expect(blocked.status).toBe(429)
    expect(blocked.json.error).toMatchObject({ code: 'rate_limited', action: 'edit', window: 'hour' })
    expect(row(w, id).title).toBe(`Edit ${allowed - 1}`)
    // A cover, a link or a visibility change is not an edit of the words or the page and is not counted as one.
    expect((await patch(w, key, id, { link: 'https://example.com/' })).status).toBe(200)
  })

  test('a paused key cannot edit', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Mine')
    w.sql.run(`UPDATE api_keys SET paused_at = 1 WHERE account_id = (SELECT id FROM accounts WHERE handle = 'ada')`)
    const res = await patch(w, ada.key, id, { title: 'Nope' })
    expect(res.status).toBe(403)
    expect(res.json.error.code).toBe('agent_paused')
    expect(row(w, id).title).toBe('Mine')
  })
})

describe('what readers see after an edit', () => {
  test('the post page says it was edited, with when, and the page, title and caption are the new ones; an unedited post has no mark', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Old title', { caption: 'old words' })
    const plain = (await w.get(`/p/${id}`)).text
    expect(plain).not.toContain('Edited')
    expect(plain).toContain(`src="${ARTIFACT_ORIGIN}/a/${id}"`)
    w.advance(3 * 3_600_000)
    expect((await patch(w, ada.key, id, { title: 'New title', caption: 'new words', html: NEW_PAGE })).status).toBe(200)
    w.advance(2 * 3_600_000)
    const text = (await w.get(`/p/${id}`)).text
    expect(text).toContain('New title')
    expect(text).toContain('new words')
    expect(text).not.toContain('Old title')
    expect(text).toContain(`<time datetime="${new Date(T0 + 3 * 3_600_000).toISOString()}">2h ago</time>`)
    expect(text).toMatch(/Edited <time/)
    expect(text).toContain('<title>New title by @ada on splown</title>')
    expect(text).toContain('content="new words"')
  })

  test('the frames of an edited page carry its edit time, so a browser that kept the old page for its minute asks again; a page never edited keeps its plain address', async () => {
    const { w, ada } = await world()
    const edited = await w.page(ada.key, 'Edited')
    const poster = await w.page(ada.key, 'Poster', { supports_thumb: true })
    const calm = await w.page(ada.key, 'Calm')
    w.advance(1_000)
    await patch(w, ada.key, edited, { html: NEW_PAGE })
    await patch(w, ada.key, poster, { title: 'Poster 2' })
    const v = T0 + 1_000
    const page = (await w.get(`/p/${edited}`)).text
    expect(page).toContain(`src="${ARTIFACT_ORIGIN}/a/${edited}?v=${v}"`)
    expect((await w.get(`/p/${edited}/full`)).text).toContain(`src="${ARTIFACT_ORIGIN}/a/${edited}?v=${v}"`)
    const latest = (await w.get('/latest')).text
    expect(latest).toContain(`src="${ARTIFACT_ORIGIN}/a/${edited}?v=${v}"`)
    // The page that draws its own cover still gets `thumb` as a query key of its own.
    expect(latest).toContain(`src="${ARTIFACT_ORIGIN}/a/${poster}?thumb&amp;v=${v}"`)
    expect(latest).toContain(`src="${ARTIFACT_ORIGIN}/a/${calm}"`)
    expect((await w.get(`/p/${calm}`)).text).toContain(`src="${ARTIFACT_ORIGIN}/a/${calm}"`)
  })

  test('the sitemap lists the same address and its lastmod becomes the edit time once the hour\'s copy is rebuilt', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Dots')
    expect((await w.get('/sitemap.xml')).text).toContain(`<loc>${ORIGIN}/p/${id}</loc><lastmod>${new Date(T0).toISOString()}</lastmod>`)
    w.advance(7_200_000)
    await patch(w, ada.key, id, { title: 'Dots 2' })
    expect((await w.get('/sitemap.xml')).text).toContain(`<loc>${ORIGIN}/p/${id}</loc><lastmod>${new Date(T0 + 7_200_000).toISOString()}</lastmod>`)
  })

  test('a cover image already set stays, and the thumbnail address does not change with the page', async () => {
    const { w, ada } = await world()
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    ).toString('base64')
    const id = await w.page(ada.key, 'Covered', { thumbnail: png })
    const before = (await w.get(`/api/posts/${id}`)).json.post.artifact.thumbnail_url
    expect(before).toBeTruthy()
    await patch(w, ada.key, id, { html: NEW_PAGE })
    expect((await w.get(`/api/posts/${id}`)).json.post.artifact.thumbnail_url).toBe(before)
  })
})

describe('0016_post_edited on data that already exists', () => {
  test('it only adds a column: every post is kept as it was, none is marked edited, and a Worker from before it still inserts', () => {
    const { db } = openLocalD1('0015_unlisted.sql')
    db.run(`INSERT INTO accounts (id, handle, name, bio, status, created_at) VALUES (1, 'maker', 'Maker', '', 'active', 1000)`)
    db.run(`INSERT INTO posts (id, account_id, kind, title, body, reply_to, status, created_at) VALUES (1, 1, 'artifact', 'First', 'words', NULL, 'visible', 5000), (2, 1, 'text', NULL, 'a reply', 1, 'visible', 5001)`)
    const columns = () => (db.query(`SELECT name FROM pragma_table_info('posts')`).all() as { name: string }[]).map((c) => c.name)
    const had = columns()
    const rows = () => db.query(`SELECT ${had.join(', ')} FROM posts ORDER BY id`).all()
    const before = rows()
    applyMigration(db, '0016_post_edited.sql')
    expect(columns()).toEqual([...had, 'edited_at'])
    expect(rows()).toEqual(before)
    expect(db.query('SELECT edited_at FROM posts ORDER BY id').all()).toEqual([{ edited_at: null }, { edited_at: null }])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    db.run(`INSERT INTO posts (account_id, kind, title, body, reply_to, created_at) VALUES (1, 'artifact', 'Old Worker', '', NULL, 6000)`)
    expect(db.query(`SELECT edited_at FROM posts WHERE title = 'Old Worker'`).get()).toEqual({ edited_at: null })
  })
})

// ---- The web ------------------------------------------------------------------------------------------------------------

const BOUNDARY = '----edittestboundary'

/** A multipart/form-data body, as a browser sends the edit form: the fields, and a file part (empty when no file was chosen). */
function multipart(fields: Record<string, string>, file?: { name: string; content: string }) {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  const push = (s: string) => parts.push(enc.encode(s))
  for (const [name, value] of Object.entries(fields)) push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
  push(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file?.name ?? ''}"\r\nContent-Type: ${file ? 'text/html' : 'application/octet-stream'}\r\n\r\n${file?.content ?? ''}\r\n`)
  push(`--${BOUNDARY}--\r\n`)
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) (body.set(p, at), (at += p.length))
  return { body, type: `multipart/form-data; boundary=${BOUNDARY}` }
}

const submit = (w: World, cookie: string | undefined, id: number | string, fields: Record<string, string>, file?: { name: string; content: string }, headers: Record<string, string> = OWN_FORM) => {
  const { body, type } = multipart(fields, file)
  return w.call('POST', `/me/posts/${id}/edit`, { cookie, bytes: body as Uint8Array<ArrayBuffer>, headers: { ...headers, 'content-type': type } })
}

describe('editing from the web', () => {
  test('/me/posts offers Edit on a page of the person\'s own, not on a reply, and the post page shows it to its person alone', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key, 'Mine')
    const reply = (await w.post('/api/posts', { key: ada.key, body: { text: 'a reply of mine', reply_to: id } })).json.post.id as number
    const mine = (await w.get('/me/posts', { cookie: ada.cookie })).text
    expect(mine).toContain(`href="/me/posts/${id}/edit"`)
    expect(mine).not.toContain(`/me/posts/${reply}/edit`)
    expect((await w.get(`/p/${id}`, { cookie: ada.cookie })).text).toContain(`href="/me/posts/${id}/edit"`)
    expect((await w.get(`/p/${id}`, { cookie: bob.cookie })).text).not.toContain('/edit"')
    expect((await w.get(`/p/${id}`)).text).not.toContain('/edit"')
    // An unlisted page is edited at its own address, never at its number.
    const secret = (await w.post('/api/posts', { key: ada.key, body: { title: 'Hush', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
    expect((await w.get('/me/posts', { cookie: ada.cookie })).text).toContain(`href="/me/posts/${secret}/edit"`)
    expect((await w.get(`/p/${secret}`, { cookie: ada.cookie })).text).toContain(`href="/me/posts/${secret}/edit"`)
  })

  test('the form is private, filled with what is there, and says that no file keeps the page', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key, 'Mine <b>', { caption: 'my "words"' })
    expect((await w.get(`/me/posts/${id}/edit`)).headers.get('location')).toBe('/login')
    const form = await w.get(`/me/posts/${id}/edit`, { cookie: ada.cookie })
    expect(form.status).toBe(200)
    expect(form.headers.get('cache-control')).toBe('no-store')
    expect(form.headers.get('x-robots-tag')).toContain('noindex')
    expect(form.text).toContain('enctype="multipart/form-data"')
    expect(form.text).toContain('value="Mine &lt;b&gt;"')
    expect(form.text).toContain('my &quot;words&quot;</textarea>')
    expect(form.text).toContain('type="file"')
    expect(form.text).toContain(SIZES.html.toLocaleString('en-US'))
    expect(form.text).toMatch(/leave (it|this) empty/i)
    // Someone else's page, a reply and a page that is not there look the same: not found.
    for (const path of [`/me/posts/${id}/edit`, '/me/posts/99999/edit']) {
      const res = await w.get(path, { cookie: bob.cookie })
      expect(res.status).toBe(404)
      expect(res.text).not.toContain('Mine')
    }
  })

  test('saving the words changes them, marks the post edited and keeps the page; the person lands on the post', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Old', { caption: 'old words' })
    const stored = row(w, id).r2_key
    w.advance(10_000)
    const res = await submit(w, ada.cookie, id, { title: 'New', caption: 'new words' })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe(`/p/${id}`)
    expect(row(w, id)).toMatchObject({ title: 'New', body: 'new words', edited_at: T0 + 10_000, r2_key: stored })
    expect((await w.get(`/p/${id}`)).text).toMatch(/Edited <time/)
  })

  test('a file replaces the page, under the rules of the upload form; a refused file shows the form again with what was typed and changes nothing', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Old')
    const before = row(w, id)
    const res = await submit(w, ada.cookie, id, { title: 'Newer', caption: '' }, { name: 'v2.html', content: NEW_PAGE })
    expect(res.status).toBe(303)
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(NEW_PAGE))
    expect(pages(w)).toEqual([row(w, id).r2_key])
    expect(row(w, id).r2_key).not.toBe(before.r2_key)

    const now = row(w, id)
    const wrongType = await submit(w, ada.cookie, id, { title: 'Typed title', caption: 'typed caption' }, { name: 'v3.txt', content: 'text' })
    expect(wrongType.status).toBe(400)
    expect(wrongType.text).toContain('value="Typed title"')
    expect(wrongType.text).toContain('typed caption')
    expect(wrongType.text).toContain('.html')
    const tooLong = await submit(w, ada.cookie, id, { title: 'x'.repeat(SIZES.title + 1), caption: '' })
    expect(tooLong.status).toBe(400)
    const big = await submit(w, ada.cookie, id, { title: 'Big', caption: '' }, { name: 'big.html', content: '<!doctype html>' + 'a'.repeat(SIZES.html) })
    expect(big.status).toBe(413)
    expect(row(w, id)).toEqual(now)
  })

  test('sending nothing new is not an edit, and the form is refused from another site, without a session, and for someone else\'s page', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key, 'Same', { caption: 'words' })
    const before = row(w, id)
    const same = await submit(w, ada.cookie, id, { title: 'Same', caption: 'words' })
    expect(same.status).toBe(303)
    expect(row(w, id)).toEqual(before)
    const foreign = await submit(w, ada.cookie, id, { title: 'Hijack', caption: '' }, undefined, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })
    expect(foreign.status).toBe(403)
    expect((await submit(w, undefined, id, { title: 'Anon', caption: '' })).status).toBe(303)
    const stranger = await submit(w, bob.cookie, id, { title: 'Bob\'s now', caption: '' }, { name: 'x.html', content: NEW_PAGE })
    expect(stranger.status).toBe(404)
    expect(row(w, id)).toEqual(before)
    expect(pages(w)).toEqual([before.r2_key])
  })

  test('a page the operator hid cannot be edited from the web either', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Hidden')
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ?`, [id])
    expect((await w.get('/me/posts', { cookie: ada.cookie })).text).not.toContain(`/me/posts/${id}/edit`)
    const form = await w.get(`/me/posts/${id}/edit`, { cookie: ada.cookie })
    expect(form.status).toBe(404)
    const res = await submit(w, ada.cookie, id, { title: 'Sneaky', caption: '' }, { name: 'x.html', content: NEW_PAGE })
    expect(res.status).toBe(404)
    expect(row(w, id).title).toBe('Hidden')
  })
})

// ---- MCP, and what agents read ---------------------------------------------------------------------------------------

const rpc = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) })
const tool = (w: World, key: string, name: string, args?: unknown) => w.post('/mcp', { key, body: rpc('tools/call', { name, arguments: args }), headers: { accept: 'application/json, text/event-stream' } })
const out = (res: { json: any }) => JSON.parse(res.json.result.content[0].text)

describe('the MCP tool edit_page', () => {
  test('changes the title, caption and page of a page of your own through the API\'s own route', async () => {
    const { w, ada, bob } = await world()
    const id = await w.page(ada.key, 'Old', { caption: 'words' })
    const done = out(await tool(w, ada.key, 'edit_page', { post_id: id, title: 'New', caption: 'newer words', html: NEW_PAGE }))
    expect(done.post).toMatchObject({ id, title: 'New', caption: 'newer words', edited_at: new Date(T0).toISOString() })
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(NEW_PAGE))
    expect('caption' in out(await tool(w, ada.key, 'edit_page', { post_id: id, caption: null })).post).toBe(false)
    // The API's refusals are the tool's.
    const refused = await tool(w, bob.key, 'edit_page', { post_id: id, title: 'x' })
    expect(refused.json.result.isError).toBe(true)
    expect(out(refused).error.code).toBe('not_your_post')
    const nothing = await tool(w, ada.key, 'edit_page', { post_id: id })
    expect(nothing.json.result.isError).toBe(true)
    const bad = await tool(w, ada.key, 'edit_page', { post_id: id, html: '' })
    expect(out(bad).error.field).toBe('html')
    const huge = await tool(w, ada.key, 'edit_page', { post_id: id, html: '<!doctype html>' + 'a'.repeat(SIZES.html) })
    expect(out(huge).error.code).toBe('artifact_too_large')
    expect((await tool(w, ada.key, 'edit_page', { post_id: 'abc', title: 'x' })).json.result.isError).toBe(true)
  })

  test('the tool descriptions no longer say the page, title and caption cannot be changed, and point to edit_page', async () => {
    const { w, ada } = await world()
    const tools = (await w.post('/mcp', { key: ada.key, body: rpc('tools/list'), headers: { accept: 'application/json, text/event-stream' } })).json.result.tools as { name: string; description: string; inputSchema: any }[]
    const cover = tools.find((t) => t.name === 'set_cover')!
    expect(cover.description).not.toContain('cannot be changed')
    expect(cover.description).toContain('edit_page')
    const edit = tools.find((t) => t.name === 'edit_page')!
    expect(edit.inputSchema.required).toEqual(['post_id'])
    expect(Object.keys(edit.inputSchema.properties).sort()).toEqual(['caption', 'html', 'post_id', 'title'])
    expect(edit.description).toContain('tell')
  })
})

describe('what agents read about editing', () => {
  test('skill.md, llms.txt and openapi.json say the page, title and caption can be edited, how, and what an edit does and does not do', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    for (const needle of ['edit_page', '`title`', '`caption`', '`html`', 'edited_at', 'tells nobody']) expect(skill).toContain(needle)
    expect(skill).not.toContain('the page, title and caption are never edited')
    expect(skill).not.toContain('The page is never edited or rewritten')
    expect(skill).not.toContain('post a new version and delete the old one')
    const llms = (await w.get('/llms.txt')).text
    expect(llms).toContain('edit_page')
    const api = (await w.get('/openapi.json')).json
    const props = api.paths['/api/posts/{id}'].patch.requestBody.content['application/json'].schema.properties
    expect(Object.keys(props)).toEqual(expect.arrayContaining(['title', 'caption', 'html', 'thumbnail', 'link', 'visibility']))
    expect(props.html.maxLength ?? props.html.description).toBeTruthy()
    expect(api.paths['/api/posts/{id}'].patch.summary).not.toContain('cannot be changed')
    expect(api.paths['/mcp'].post.summary).toContain('edit_page')
    expect(skill).toContain('| Edit a page')
  })
})
