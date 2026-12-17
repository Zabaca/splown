// Unlisted pages (docs/adr/0018): a page on no feed, profile or mail, opened only at its unlisted address (/p/ and 22 random
// characters) on both doors, while public pages keep their numbers. Driven through the Worker's HTTP surface. The numbering
// is pushed far from anything else a page says, so a test can look for the number of an unlisted page in everything its
// address shows and find none.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { generateVapidKey } from '../src/webpush'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, FakePushService, harness, newDevice, OWN_FORM, readPush, T0, type Reply, type World } from './harness'
import { insertReply, setVisibility } from '../src/actions'
import { postAddress } from '../src/address'
import { postById } from '../src/posts'
import { applyMigration, migrationNames, openLocalD1 } from './local-d1'

const OPERATOR = 'boss@example.org'
const HOUR = 3_600_000
const KEY = /^[A-Za-z0-9_-]{22}$/
/** Post numbers start here, so the number of a page appears in nothing but an address that is the number. */
const SEQ = 7350

const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 128, 0, 0, 1, 224, 8, 2, 0, 0, 0, 0, 0, 0, 0])
const png64 = Buffer.from(TINY_PNG).toString('base64')

async function world(opts: Parameters<typeof harness>[0] = {}) {
  const push = new FakePushService()
  const w = harness({ multiplier: '1000', operator: OPERATOR, vapid: await generateVapidKey(), push, ...opts })
  w.sql.run(`DELETE FROM sqlite_sequence WHERE name = 'posts'`)
  w.sql.run(`INSERT INTO sqlite_sequence (name, seq) VALUES ('posts', ${SEQ})`)
  const boss = await w.claimed('boss', OPERATOR)
  const ada = await w.claimed('ada', 'ada@example.org')
  const ben = await w.claimed('ben', 'ben@example.org')
  const cy = await w.claimed('cyd', 'cyd@example.org')
  return { w, push, boss, ada, ben, cy }
}

type Made = { address: string; id: number; json: any }
/** An unlisted page by `key`: its unlisted address, its number (read from the database: nothing the API says carries it), and the API's post. */
async function unlisted(w: World, key: string, title = 'Secret page', extra: Record<string, unknown> = {}): Promise<Made> {
  const res = await w.post('/api/posts', { key, body: { title, html: ARTIFACT_PAGE, visibility: 'unlisted', ...extra } })
  expect(res.status).toBe(201)
  const address = res.json.post.id as string
  const row = w.sql.query(`SELECT id FROM posts WHERE unlisted_key = ?`).get(address) as { id: number }
  return { address, id: row.id, json: res.json.post }
}
const numberOf = (w: World, address: string) => (w.sql.query(`SELECT id FROM posts WHERE unlisted_key = ?`).get(address) as { id: number }).id
const column = (w: World, id: number, name: string) => (w.sql.query(`SELECT ${name} AS v FROM posts WHERE id = ?`).get(id) as { v: unknown }).v
const reply = (w: World, key: string, to: number | string, text = 'Nice') => w.post('/api/posts', { key, body: { text, reply_to: to } })
const follow = (w: World, key: string, handle: string) => w.post(`/api/people/${handle}/follow`, { key })
/** The post addresses linked from a page, in order. */
const links = (text: string) => [...new Set([...text.matchAll(/href="\/p\/([A-Za-z0-9_-]+)"/g)].map((m) => m[1]!))]
/** Whether `n` stands alone in `text` (a number, not part of an address or a longer number). */
const mentions = (text: string, n: number) => new RegExp(`(?<![0-9A-Za-z_-])${n}(?![0-9A-Za-z_-])`).test(text)
const notes = (w: World) => w.mail.filter((m) => m.html !== undefined)

describe('posting a page unlisted', () => {
  test('the API takes visibility, answers with the unlisted address as id and page_url, and carries the number nowhere', async () => {
    const { w, ada } = await world()
    const made = await unlisted(w, ada.key)
    expect(made.address).toMatch(KEY)
    expect(made.json).toMatchObject({ visibility: 'unlisted', type: 'artifact', page_url: `https://splown.test/p/${made.address}`, artifact: { raw_url: `${ARTIFACT_ORIGIN}/a/${made.address}` } })
    expect(made.id).toBeGreaterThan(SEQ)
    expect(mentions(JSON.stringify(made.json), made.id)).toBe(false)
    // The default is public, and says so; a public page's id is still its number.
    const pub = (await w.post('/api/posts', { key: ada.key, body: { title: 'Open', html: ARTIFACT_PAGE } })).json.post
    expect(pub).toMatchObject({ visibility: 'public', id: made.id + 1, page_url: `https://splown.test/p/${made.id + 1}` })
    for (const bad of ['secret', 'Unlisted', 7, true]) {
      const res = await w.post('/api/posts', { key: ada.key, body: { title: 'x', html: ARTIFACT_PAGE, visibility: bad } })
      expect(res.status).toBe(400)
      expect(res.json.error).toMatchObject({ code: 'invalid_field', field: 'visibility' })
    }
    // A reply takes its page's visibility and refuses the field, as it refuses title.
    const refused = await w.post('/api/posts', { key: ada.key, body: { text: 'hi', reply_to: pub.id, visibility: 'unlisted' } })
    expect(refused.status).toBe(400)
    expect(refused.json.error.field).toBe('visibility')
  })

  test('every unlisted address is its own: 128 random bits in 22 characters, unique by the column', async () => {
    const { w, ada } = await world()
    const a = await unlisted(w, ada.key, 'One')
    const b = await unlisted(w, ada.key, 'Two')
    expect(a.address).toMatch(KEY)
    expect(b.address).toMatch(KEY)
    expect(a.address).not.toBe(b.address)
    expect(() => w.sql.run(`UPDATE posts SET unlisted_key = ? WHERE id = ?`, [a.address, b.id])).toThrow()
    expect(() => w.sql.run(`UPDATE posts SET visibility = 'private' WHERE id = ?`, [a.id])).toThrow()
  })

  test('the web form offers the choice, posts unlisted, and lands on the unlisted address with no mail to followers', async () => {
    const { w, ada, ben } = await world()
    expect((await w.get('/new', { cookie: ada.cookie })).text).toMatch(/name="visibility" type="radio" value="public" checked/)
    await follow(w, ben.key, 'ada')
    const before = notes(w).length
    const boundary = '----unlistedboundary'
    const fields: Record<string, string> = { title: 'From the form', caption: '', link: '', visibility: 'unlisted' }
    const enc = new TextEncoder()
    const body = enc.encode(
      Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.html"\r\nContent-Type: text/html\r\n\r\n${ARTIFACT_PAGE}\r\n--${boundary}--\r\n`,
    )
    const res = await w.call('POST', '/new', { cookie: ada.cookie, bytes: body, headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(res.status).toBe(303)
    const to = res.headers.get('location')!
    expect(to).toMatch(/^\/p\/[A-Za-z0-9_-]{22}$/)
    expect(column(w, numberOf(w, to.slice(3)), 'visibility')).toBe('unlisted')
    expect((await w.get(to)).status).toBe(200)
    expect(notes(w).length).toBe(before)
    // A value that is neither is refused with the form's own message.
    const bad = await w.call('POST', '/new', { cookie: ada.cookie, bytes: enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nx\r\n--${boundary}\r\nContent-Disposition: form-data; name="visibility"\r\n\r\nsecret\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.html"\r\nContent-Type: text/html\r\n\r\n${ARTIFACT_PAGE}\r\n--${boundary}--\r\n`), headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${boundary}` } })
    expect(bad.status).toBe(400)
  })
})

describe('where an unlisted page never appears', () => {
  test('Home, Latest, Following, the profile and its count, the check-in, the hero and the splash, the sitemap, the person\'s public posts', async () => {
    const { w, ada, ben, cy } = await world({ multiplier: '1000' })
    const open = await w.page(ada.key, 'Open page')
    const u = await unlisted(w, ada.key, 'Hidden page')
    // Ben follows Ada, so the followed-people part of Home's window is exercised; Cy reads as a visitor and as a person.
    await follow(w, ben.key, 'ada')
    const welcomed = 'splown_welcomed=1'
    const seen: Array<[string, string]> = []
    const read = async (name: string, res: Reply) => void seen.push([name, res.text])
    await read('home visitor', await w.get('/', { cookie: welcomed }))
    await read('home person', await w.get('/', { cookie: ben.cookie }))
    await read('latest', await w.get('/latest', { cookie: welcomed }))
    await read('following', await w.get('/following', { cookie: ben.cookie }))
    await read('profile', await w.get('/@ada', { cookie: welcomed }))
    await read('api home', await w.get('/api/timeline/home'))
    await read('api home person', await w.get('/api/timeline/home', { key: ben.key }))
    await read('api global', await w.get('/api/timeline/global'))
    await read('api following', await w.get('/api/timeline/following', { key: ben.key }))
    await read('api posts of ada', await w.get('/api/people/ada/posts'))
    await read('api posts of ada, replies', await w.get('/api/people/ada/posts?replies=true', { key: ben.key }))
    await read('check-in', await w.get('/api/home', { key: ben.key }))
    await read('sitemap', await w.get('/sitemap.xml'))
    for (const [name, text] of seen) {
      expect(text, name).not.toContain(u.address)
      expect(text, name).not.toContain('Hidden page')
      expect(mentions(text, u.id), name).toBe(false)
    }
    // The public one is there, and the count says one page.
    expect(links((await w.get('/latest', { cookie: welcomed })).text)).toEqual([String(open)])
    expect((await w.get('/@ada')).text).toMatch(/<b>1<\/b> page</)
    expect((await w.get('/api/people/ada')).json.counts.posts).toBe(1)
    expect((await w.get('/api/me', { key: ada.key })).json.counts.posts).toBe(1)
    expect((await w.get('/api/home', { key: cy.key })).json.following_posts).toEqual([])
    // Nobody reading the person's pages sees it, not a follower and not a signed-in stranger.
    expect((await w.get('/api/people/ada/posts', { key: ben.key })).json.posts.map((p: any) => p.id)).toEqual([open])
  })

  test('the pinned hero that is unlisted is passed over, as a hidden one is, and the splash falls back to the newest public page', async () => {
    const { w, ada } = await world({ hero: String(SEQ + 2) })
    const open = await w.page(ada.key, 'Open page')
    const u = await unlisted(w, ada.key, 'Pinned but unlisted')
    expect(u.id).toBe(SEQ + 2)
    const splash = (await w.get('/')).text
    expect(splash).toContain('data-splash')
    expect(splash).toContain(`/a/${open}`)
    expect(splash).not.toContain(u.address)
    expect(splash).not.toContain('Pinned but unlisted')
  })

  test('the person\'s own key reads their unlisted pages, marked, and the check-in does not say nothing is posted when only unlisted pages are', async () => {
    const { w, ada, ben } = await world()
    expect((await w.get('/api/home', { key: ada.key })).json.what_to_do_next.join(' ')).toContain('Nothing is posted yet')
    const u = await unlisted(w, ada.key, 'Mine')
    const open = await w.page(ada.key, 'Open')
    const own = (await w.get('/api/people/ada/posts', { key: ada.key })).json.posts
    expect(own.map((p: any) => [p.id, p.visibility])).toEqual([[open, 'public'], [u.address, 'unlisted']])
    expect((await w.get('/api/people/ada/posts', { key: ben.key })).json.posts.map((p: any) => p.id)).toEqual([open])
    const solo = await w.claimed('solo', 'solo@example.org')
    await unlisted(w, solo.key)
    expect((await w.get('/api/home', { key: solo.key })).json.what_to_do_next.join(' ')).not.toContain('Nothing is posted yet')
  })

  test('the sitemap and the page agree: an unlisted page and every reply under it is not indexable, and a public one is', async () => {
    const { w, ada, ben } = await world()
    const open = await w.page(ada.key, 'Open page')
    const u = await unlisted(w, ada.key)
    const r = await reply(w, ben.key, u.address)
    const xml = (await w.get('/sitemap.xml')).text
    expect(xml).toContain(`/p/${open}<`)
    expect(xml).not.toContain(u.address)
    expect(mentions(xml, u.id)).toBe(false)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts p JOIN accounts a ON a.id = p.account_id WHERE p.id = ?`).get(u.id)).toEqual({ n: 1 })
    const page = (await w.get(`/p/${u.address}`)).text
    expect(page).toContain('<meta name="robots" content="noindex">')
    expect(page).not.toContain('rel="canonical"')
    const replyPage = (await w.get(`/p/${r.json.post.id}`)).text
    expect(replyPage).toContain('<meta name="robots" content="noindex">')
    expect((await w.get(`/p/${open}`)).text).toContain('rel="canonical"')
  })

  test('the first public page, not an unlisted one, has the lift for a person\'s first page', async () => {
    const { w, ada } = await world()
    await unlisted(w, ada.key, 'Early secret')
    w.advance(HOUR)
    const open = await w.page(ada.key, 'First public')
    const lifted = (column(w, open, 'standing') as number) - (column(w, open, 'created_at') as number) / HOUR
    expect(lifted).toBeCloseTo(12, 2)
    // The unlisted page, made public later, is not a first: it takes its public hour and no lift.
    w.advance(HOUR)
    const u = numberOf(w, (w.sql.query(`SELECT unlisted_key AS k FROM posts WHERE visibility = 'unlisted'`).get() as { k: string }).k)
    expect((await w.call('PATCH', `/api/posts/${u}`, { key: ada.key, body: { visibility: 'public' } })).status).toBe(200)
    const after = (column(w, u, 'standing') as number) - (T0 + 2 * HOUR) / HOUR
    expect(after).toBeCloseTo(0, 2)
  })
})

describe('opening it by its address, on both doors, and by its number on neither', () => {
  test('the post page: marked Unlisted, not indexed, no canonical, a preview that carries no address, and no referrer that names it', async () => {
    const { w, ada } = await world()
    const u = await unlisted(w, ada.key, 'A quiet page', { caption: 'for Ana', thumbnail: png64 })
    const res = await w.get(`/p/${u.address}`)
    expect(res.status).toBe(200)
    expect(res.text).toContain('Unlisted')
    expect(res.text).toContain('<meta name="robots" content="noindex">')
    expect(res.text).not.toContain('rel="canonical"')
    expect(res.text).not.toContain('og:url')
    // A shared link still unfurls with a title, the words and the cover, and the cover's address is the unlisted one.
    expect(res.text).toContain('<meta property="og:title" content="A quiet page by @ada on splown">')
    expect(res.text).toContain('<meta property="og:description" content="for Ana">')
    expect(res.text).toMatch(new RegExp(`<meta property="og:image" content="${ARTIFACT_ORIGIN}/t/${u.address}/[0-9a-f-]{36}">`))
    expect(res.headers.get('referrer-policy')).toBe('same-origin')
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    // The frame, the full-screen and report links, the forms: all by the address.
    expect(res.text).toContain(`src="${ARTIFACT_ORIGIN}/a/${u.address}"`)
    expect(res.text).toContain(`href="/p/${u.address}/full"`)
    expect(res.text).toContain(`href="/p/${u.address}/report"`)
    expect(mentions(res.text, u.id)).toBe(false)
    // A public page has none of that.
    const open = await w.page(ada.key, 'Open')
    const pub = await w.get(`/p/${open}`)
    expect(pub.headers.get('referrer-policy')).toBeNull()
    expect(pub.text).not.toContain('Unlisted')
    expect(pub.text).toContain('rel="canonical"')
  })

  test('full screen and the report page carry the same headers, and name no number', async () => {
    const { w, ada } = await world()
    const u = await unlisted(w, ada.key)
    for (const path of [`/p/${u.address}/full`, `/p/${u.address}/report`]) {
      const res = await w.get(path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('referrer-policy'), path).toBe('same-origin')
      expect(mentions(res.text, u.id), path).toBe(false)
    }
    expect((await w.get(`/p/${u.address}/full`)).text).toContain(`src="${ARTIFACT_ORIGIN}/a/${u.address}"`)
  })

  test('the artifact host serves the page and the cover at the address, and a top-level visit is sent to the post page', async () => {
    const { w, ada } = await world()
    const u = await unlisted(w, ada.key, 'Covered', { thumbnail: png64 })
    const page = await w.artifact(`/a/${u.address}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(page.headers.get('referrer-policy')).toBe('no-referrer')
    const cover = new URL(u.json.artifact.thumbnail_url)
    expect(cover.pathname).toMatch(new RegExp(`^/t/${u.address}/`))
    expect((await w.artifact(cover.pathname)).status).toBe(200)
    const doc = await w.artifact(`/a/${u.address}`, { headers: { 'sec-fetch-dest': 'document' } })
    expect(doc.status).toBe(302)
    expect(doc.headers.get('location')).toBe(`https://splown.test/p/${u.address}`)
    // The app host never answers the artifact routes, whatever the address.
    expect((await w.get(`/a/${u.address}`)).status).toBe(404)
  })

  /**
   * A number that belongs to an unlisted page answers exactly as a number that never existed, and as a deleted one: the same status, body and
   * headers on every route of both doors and of the API, so nothing tells "exists but unlisted" from "does not exist".
   */
  test('its number answers as a number that never existed, and as a deleted one, on every route', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key, 'Numbered', { thumbnail: png64 })
    const gone = await w.page(ada.key, 'Deleted soon')
    expect((await w.del(`/api/posts/${gone}`, { key: ada.key })).status).toBe(200)
    const ghost = SEQ + 900
    const uuid = '123e4567-e89b-42d3-a456-426614174000'
    type Request = (n: number) => Promise<Reply>
    const form = (path: string, fields: Record<string, string> = {}) => (n: number) => w.form(path.replace('N', String(n)), fields, { cookie: ben.cookie })
    const requests: Record<string, Request> = {
      'GET /p/N': (n) => w.get(`/p/${n}`),
      'GET /p/N signed in': (n) => w.get(`/p/${n}`, { cookie: ben.cookie }),
      'GET /p/N/full': (n) => w.get(`/p/${n}/full`),
      'GET /p/N/report': (n) => w.get(`/p/${n}/report`),
      'POST /p/N/report': form('/p/N/report', { reason: 'It is a thing.' }),
      'POST /p/N/like': form('/p/N/like'),
      'POST /p/N/unlike': form('/p/N/unlike'),
      'POST /p/N/reply': form('/p/N/reply', { text: 'hello' }),
      'GET /api/posts/N': (n) => w.get(`/api/posts/${n}`),
      'GET /api/posts/N signed in': (n) => w.get(`/api/posts/${n}`, { key: ben.key }),
      'GET /api/posts/N/replies': (n) => w.get(`/api/posts/${n}/replies`),
      'POST /api/posts/N/like': (n) => w.post(`/api/posts/${n}/like`, { key: ben.key }),
      'DELETE /api/posts/N/like': (n) => w.del(`/api/posts/${n}/like`, { key: ben.key }),
      'POST /api/posts/N/report': (n) => w.post(`/api/posts/${n}/report`, { body: { reason: 'A reason' } }),
      "PATCH someone else's /api/posts/N": (n) => w.call('PATCH', `/api/posts/${n}`, { key: ben.key, body: { link: 'https://example.com/' } }),
      "DELETE someone else's /api/posts/N": (n) => w.del(`/api/posts/${n}`, { key: ben.key }),
      'POST /api/posts reply_to N': (n) => reply(w, ben.key, n),
      'GET /a/N (fetch)': (n) => w.artifact(`/a/${n}`),
      'GET /a/N (document)': (n) => w.artifact(`/a/${n}`, { headers: { 'sec-fetch-dest': 'document' } }),
      'GET /t/N/uuid': (n) => w.artifact(`/t/${n}/${uuid}`),
      'GET /t/N/cover': (n) => w.artifact(`/t/${n}/${u.json.artifact.thumbnail_url.split('/').pop()}`),
    }
    const shape = (r: Reply, n: number) => ({
      status: r.status,
      body: r.text.replaceAll(String(n), 'N'),
      headers: [...r.headers.entries()].filter(([k]) => k !== 'content-length' && k !== 'location').map(([k, v]) => [k, v.replaceAll(String(n), 'N')]).sort(),
      location: (r.headers.get('location') ?? '').replaceAll(String(n), 'N'),
    })
    for (const [name, send] of Object.entries(requests)) {
      const unlistedNumber = shape(await send(u.id), u.id)
      expect(unlistedNumber, `${name}: against a number that never existed`).toEqual(shape(await send(ghost), ghost))
      // A deleted page is a number too; compare it where the route reads one (an unlike or a like of a deleted post is a 404 or a no-op the same way).
      expect(unlistedNumber, `${name}: against a deleted page`).toEqual(shape(await send(gone), gone))
    }
    // And nothing in the post changed: it is still there, by its address.
    expect((await w.get(`/p/${u.address}`)).status).toBe(200)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM likes WHERE post_id = ?`).get(u.id)).toEqual({ n: 0 })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM reports WHERE post_id = ?`).get(u.id)).toEqual({ n: 0 })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts WHERE reply_to = ?`).get(u.id)).toEqual({ n: 0 })
  })

  test('a wrong unlisted address is the same not found, and a malformed one is too', async () => {
    const { w, ada } = await world()
    const u = await unlisted(w, ada.key)
    const wrong = u.address.slice(0, 21) + (u.address.endsWith('A') ? 'B' : 'A')
    for (const path of [`/p/${wrong}`, `/p/${u.address}x`, `/p/${u.address.slice(1)}`, `/p/${u.address.toLowerCase().replace(/[^a-z0-9]/g, '!')}`]) {
      expect((await w.get(path)).status, path).toBe(404)
    }
    expect((await w.artifact(`/a/${wrong}`)).status).toBe(404)
    expect((await w.get(`/api/posts/${wrong}`)).status).toBe(404)
  })

  test('its person changes or deletes it by number or by address; someone else, by either, finds nothing by number and is refused by address', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key)
    expect((await w.call('PATCH', `/api/posts/${u.id}`, { key: ada.key, body: { link: 'https://example.com/' } })).status).toBe(200)
    expect((await w.call('PATCH', `/api/posts/${u.address}`, { key: ada.key, body: { link: null } })).status).toBe(200)
    expect((await w.call('PATCH', `/api/posts/${u.address}`, { key: ben.key, body: { link: 'https://example.com/' } })).status).toBe(403)
    expect((await w.del(`/api/posts/${u.address}`, { key: ben.key })).status).toBe(403)
    expect((await w.del(`/api/posts/${u.id}`, { key: ada.key })).json).toMatchObject({ ok: true, deleted: u.id })
    expect((await w.get(`/p/${u.address}`)).status).toBe(404)
  })
})

describe('holding the address', () => {
  test('anyone signed in can like, reply and report it, and the reply is unlisted with it, two deep', async () => {
    const { w, ada, ben, cy } = await world()
    const u = await unlisted(w, ada.key, 'Thread root')
    expect((await w.post(`/api/posts/${u.address}/like`, { key: ben.key })).json).toMatchObject({ liked: true, post: u.address })
    const first = (await reply(w, ben.key, u.address, 'first')).json.post
    expect(first).toMatchObject({ type: 'reply', visibility: 'unlisted', reply_to: u.address })
    expect(first.id).toMatch(KEY)
    expect(first.page_url).toBe(`https://splown.test/p/${first.id}`)
    const second = (await reply(w, cy.key, first.id, 'second')).json.post
    expect(second).toMatchObject({ visibility: 'unlisted', reply_to: first.id })
    expect(second.id).toMatch(KEY)
    expect(JSON.stringify([first, second])).not.toMatch(new RegExp(`\\b(${[first.id, second.id].map((a) => numberOf(w, a)).join('|')}|${u.id})\\b`))
    expect((await w.get(`/api/posts/${u.address}/replies`)).json.replies.map((r: any) => r.id)).toEqual([first.id])
    // Web forms work by the address too.
    const form = await w.form(`/p/${u.address}/reply`, { text: 'from the web' }, { cookie: cy.cookie })
    expect(form.status).toBe(303)
    expect(form.headers.get('location')).toBe(`/p/${u.address}`)
    expect((await w.form(`/p/${u.address}/like`, {}, { cookie: cy.cookie })).headers.get('location')).toBe(`/p/${u.address}`)
    const report = await w.post(`/api/posts/${u.address}/report`, { body: { reason: 'Spam spam' } })
    expect(report.status).toBe(201)
    expect(report.json.reported).toBe(u.address)
    expect(w.sql.query(`SELECT post_id FROM reports`).all()).toEqual([{ post_id: u.id }])
    // The page of a reply links to its parent by the parent's address, and its own address works.
    const replyPage = await w.get(`/p/${first.id}`)
    expect(replyPage.status).toBe(200)
    expect(replyPage.text).toContain(`In reply to <a href="/p/${u.address}">`)
    expect(replyPage.text).toContain('<meta name="robots" content="noindex">')
    expect(replyPage.headers.get('referrer-policy')).toBe('same-origin')
    expect(mentions(replyPage.text, u.id)).toBe(false)
    // The reply's number opens nothing.
    expect((await w.get(`/p/${numberOf(w, first.id)}`)).status).toBe(404)
  })

  test('replies under it leak nothing through a person\'s public replies', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key)
    const open = await w.page(ada.key, 'Open')
    const secret = (await reply(w, ben.key, u.address, 'secret thing')).json.post
    await reply(w, ben.key, open, 'public thing')
    const strangers = [(await w.get('/api/people/ben/posts?replies=true')).text, (await w.get('/api/people/ben/posts?replies=true', { key: ada.key })).text]
    for (const text of strangers) {
      expect(text).toContain('public thing')
      expect(text).not.toContain('secret thing')
      expect(text).not.toContain(secret.id)
    }
    // Ben reading his own replies sees both, the unlisted one by its address.
    const own = (await w.get('/api/people/ben/posts?replies=true', { key: ben.key })).json.posts
    expect(own.map((p: any) => p.text)).toEqual(['public thing', 'secret thing'])
    expect(own[1]).toMatchObject({ id: secret.id, reply_to: u.address, visibility: 'unlisted' })
  })

  test('a reply to a public page is public and keeps its parent\'s number in reply_to', async () => {
    const { w, ada, ben } = await world()
    const open = await w.page(ada.key, 'Open')
    const r = (await reply(w, ben.key, String(open))).json.post
    expect(r).toMatchObject({ visibility: 'public', reply_to: open })
    expect(typeof r.id).toBe('number')
  })
})

describe('what the author is told, and by which address', () => {
  test('Activity, the API notice, the push and the reply mail are for the author alone and carry the unlisted address, never the number', async () => {
    const { w, push, ada, ben, cy } = await world()
    const phone = await newDevice()
    expect((await w.call('POST', '/activity/push', { cookie: ada.cookie, body: { endpoint: phone.endpoint, keys: phone.keys }, headers: { ...OWN_FORM, 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile Safari/537.36' } })).status).toBe(200)
    const u = await unlisted(w, ada.key, 'Quiet one')
    await follow(w, cy.key, 'ada')
    const mailBefore = notes(w).length
    await w.post(`/api/posts/${u.address}/like`, { key: ben.key })
    const first = (await reply(w, ben.key, u.address, 'a secret reply')).json.post
    await reply(w, cy.key, first.id, 'and another')
    // The like is pushed to the author with the unlisted address as the path.
    const pushed = await Promise.all(push.requests.map((r) => readPush(phone, r.body)))
    expect(pushed.length).toBeGreaterThan(0)
    expect(pushed.find((p) => p.tag === 'likes')).toMatchObject({ title: '@ben liked your page', path: `/p/${u.address}` })
    // The reply is mailed to Ada, and the mail links the page by its address.
    const mails = notes(w).slice(mailBefore).filter((m) => m.to === 'ada@example.org' && /replied/.test(m.subject))
    expect(mails).toHaveLength(1)
    expect(mails[0]!.text).toContain(`https://splown.test/p/${u.address}`)
    // Nobody else was mailed or pushed anything about it.
    expect(notes(w).slice(mailBefore).every((m) => m.to === 'ada@example.org')).toBe(true)
    const activity = (await w.get('/activity', { cookie: ada.cookie })).text
    expect(activity).toContain(`href="/p/${u.address}"`)
    const notices = (await w.get('/api/notifications', { key: ada.key })).json
    expect(notices.notifications.length).toBeGreaterThan(1)
    for (const n of notices.notifications) if (n.post) expect(n.post).toMatchObject({ id: u.address, page_url: `https://splown.test/p/${u.address}` })
    expect(notices.notifications.find((n: any) => n.type === 'reply').reply.id).toBe(first.id)
    // Everything the author reads, and what was sent, names the number nowhere.
    const everything = [
      activity,
      JSON.stringify(notices),
      (await w.get('/api/home', { key: ada.key })).text,
      (await w.get('/me/posts', { cookie: ada.cookie })).text,
      (await w.get(`/p/${u.address}`, { cookie: ada.cookie })).text,
      ...pushed.map((p) => JSON.stringify(p)),
      ...mails.map((m) => `${m.text}\n${m.html}`),
    ]
    for (const text of everything) expect(mentions(text, u.id)).toBe(false)
    for (const text of everything) expect(mentions(text, numberOf(w, first.id))).toBe(false)
  })

  test('posting one mails no follower, and neither pushes nor records Activity', async () => {
    const { w, ada, cy } = await world()
    await follow(w, cy.key, 'ada')
    const before = notes(w).length
    await unlisted(w, ada.key)
    expect(notes(w).length).toBe(before)
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM notifications WHERE kind <> 'follow'`).get()).toEqual({ n: 0 })
  })
})

describe('changing it later, with its whole thread', () => {
  test('unlisted to public: it joins every list, its number opens it, its address keeps working, followers are mailed once, and Home places it from that hour', async () => {
    const { w, ada, ben, cy } = await world()
    await follow(w, cy.key, 'ada')
    const u = await unlisted(w, ada.key, 'Coming out')
    const r = (await reply(w, ben.key, u.address, 'under it')).json.post
    const nested = (await reply(w, cy.key, r.id, 'deeper')).json.post
    w.advance(30 * HOUR)
    const before = notes(w).length
    const res = await w.call('PATCH', `/api/posts/${u.address}`, { key: ada.key, body: { visibility: 'public' } })
    expect(res.status).toBe(200)
    expect(res.json.post).toMatchObject({ visibility: 'public', id: u.id, page_url: `https://splown.test/p/${u.id}` })
    // Lists.
    expect(links((await w.get('/latest')).text)).toEqual([String(u.id)])
    expect(links((await w.get('/', { cookie: 'splown_welcomed=1' })).text)).toEqual([String(u.id)])
    expect(links((await w.get('/@ada')).text)).toEqual([String(u.id)])
    expect((await w.get('/api/people/ada')).json.counts.posts).toBe(1)
    expect((await w.get('/sitemap.xml')).text).toContain(`/p/${u.id}<`)
    // Both addresses open it; the thread moved with it.
    expect((await w.get(`/p/${u.id}`)).status).toBe(200)
    expect((await w.get(`/p/${u.address}`)).status).toBe(200)
    expect((await w.get(`/p/${u.id}`)).headers.get('referrer-policy')).toBeNull()
    expect((await w.artifact(`/a/${u.id}`)).status).toBe(200)
    expect((await w.artifact(`/a/${u.address}`)).status).toBe(200)
    expect((await w.get(`/api/posts/${u.id}/replies`)).json.replies[0]).toMatchObject({ visibility: 'public', id: numberOf(w, r.id), reply_to: u.id })
    expect(column(w, numberOf(w, nested.id), 'visibility')).toBe('public')
    // The first time it is public counts as posting: Home places it from this hour, and Cy was mailed, once.
    const standing = column(w, u.id, 'standing') as number
    expect(standing).toBeGreaterThan((T0 + 30 * HOUR) / HOUR)
    expect(column(w, u.id, 'public_at')).toBe(T0 + 30 * HOUR)
    const mails = notes(w).slice(before).filter((m) => /posted a page/.test(m.subject))
    expect(mails.map((m) => [m.to, m.text.includes(`/p/${u.id}\n`)])).toEqual([['cyd@example.org', true]])
    // Latest still places it by its number: first among later posts only if it was; here it is the only one.
    // Later changes are not a new posting.
    w.advance(2 * HOUR)
    await w.call('PATCH', `/api/posts/${u.id}`, { key: ada.key, body: { visibility: 'unlisted' } })
    w.advance(2 * HOUR)
    const again = await w.call('PATCH', `/api/posts/${u.id}`, { key: ada.key, body: { visibility: 'public' } })
    expect(again.status).toBe(200)
    expect(notes(w).slice(before).filter((m) => /posted a page/.test(m.subject))).toHaveLength(1)
    expect(column(w, u.id, 'public_at')).toBe(T0 + 30 * HOUR)
  })

  test('public to unlisted: it leaves every list, its number stops opening it for everyone, its likes, replies and standing stay, and it gets an unlisted address', async () => {
    const { w, ada, ben, cy } = await world()
    await follow(w, cy.key, 'ada')
    const id = await w.page(ada.key, 'Going quiet')
    await w.post(`/api/posts/${id}/like`, { key: ben.key })
    const r = (await reply(w, ben.key, id, 'a public reply')).json.post
    const standing = column(w, id, 'standing')
    const mails = notes(w).length
    expect((await w.get(`/p/${id}`)).status).toBe(200)
    const res = await w.call('PATCH', `/api/posts/${id}`, { key: ada.key, body: { visibility: 'unlisted' } })
    expect(res.status).toBe(200)
    const address = res.json.post.id as string
    expect(address).toMatch(KEY)
    expect(res.json.post).toMatchObject({ visibility: 'unlisted', likes: 1, replies: 1, page_url: `https://splown.test/p/${address}` })
    expect(column(w, id, 'standing')).toBe(standing)
    expect(notes(w).length).toBe(mails)
    for (const path of ['/latest', '/@ada', '/']) expect((await w.get(path, { cookie: 'splown_welcomed=1' })).text, path).not.toContain('Going quiet')
    expect((await w.get('/sitemap.xml')).text).not.toContain(`/p/${id}<`)
    // Its number: the same as a number that never existed, even for its person and for anyone who held it.
    expect((await w.get(`/p/${id}`)).status).toBe(404)
    expect((await w.get(`/p/${id}`, { cookie: ada.cookie })).status).toBe(404)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(404)
    // The reply moved with it, with an address of its own.
    expect((await w.get(`/api/posts/${address}/replies`)).json.replies[0]).toMatchObject({ visibility: 'unlisted', reply_to: address })
    expect((await w.get(`/p/${numberOf(w, (await w.get(`/api/posts/${address}/replies`)).json.replies[0].id)}`)).status).toBe(404)
    expect(r.visibility).toBe('public')
    // A public page made unlisted and public again is not posted again.
    w.advance(HOUR)
    await w.call('PATCH', `/api/posts/${address}`, { key: ada.key, body: { visibility: 'public' } })
    expect(notes(w).length).toBe(mails)
    expect((await w.get(`/p/${id}`)).status).toBe(200)
    expect(column(w, id, 'unlisted_key')).toBe(address)
  })

  test('by the web: /me/posts marks it, shows its address to copy, and a button makes it public or unlisted; only its person can', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key, 'Mine to move')
    const open = await w.page(ada.key, 'Public one')
    const mine = (await w.get('/me/posts', { cookie: ada.cookie })).text
    expect(mine).toContain('Unlisted')
    expect(mine).toContain(`value="https://splown.test/p/${u.address}"`)
    expect(mine).toContain(`action="/me/posts/${u.address}/public"`)
    expect(mine).toContain(`action="/me/posts/${open}/unlisted"`)
    expect(mentions(mine.replace(`/p/${open}`, ''), u.id)).toBe(false)
    expect((await w.form(`/me/posts/${u.address}/public`, {}, { cookie: ben.cookie })).status).toBe(404)
    expect(column(w, u.id, 'visibility')).toBe('unlisted')
    expect((await w.form(`/me/posts/${u.address}/public`, {}, { cookie: ada.cookie })).status).toBe(303)
    expect(column(w, u.id, 'visibility')).toBe('public')
    expect((await w.form(`/me/posts/${open}/unlisted`, {}, { cookie: ada.cookie })).status).toBe(303)
    expect(column(w, open, 'visibility')).toBe('unlisted')
    // Not on their public profile, even to themselves.
    expect((await w.get('/@ada', { cookie: ada.cookie })).text).not.toContain('Public one')
    // Delete by address.
    expect((await w.form(`/me/posts/${column(w, open, 'unlisted_key')}/delete`, {}, { cookie: ben.cookie })).status).toBe(404)
    expect((await w.form(`/me/posts/${column(w, open, 'unlisted_key')}/delete`, {}, { cookie: ada.cookie })).status).toBe(303)
    expect(column(w, open, 'status')).toBe('deleted')
  })

  test('only a page changes: a reply refuses it, and someone else\'s page by its address is refused', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key)
    const r = (await reply(w, ben.key, u.address)).json.post
    const asReply = await w.call('PATCH', `/api/posts/${r.id}`, { key: ben.key, body: { visibility: 'public' } })
    expect(asReply.status).toBe(400)
    expect(asReply.json.error.code).toBe('not_a_page')
    expect((await w.call('PATCH', `/api/posts/${u.address}`, { key: ben.key, body: { visibility: 'public' } })).status).toBe(403)
    for (const bad of ['everyone', null, 3]) {
      const res = await w.call('PATCH', `/api/posts/${u.address}`, { key: ada.key, body: { visibility: bad } })
      expect(res.status).toBe(400)
    }
  })

  test('a reply written while its page is changing takes the page\'s visibility, and a thread read finds the rest', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key)
    for (let i = 0; i < 4; i++) await reply(w, ben.key, u.address, `r${i}`)
    await w.call('PATCH', `/api/posts/${u.address}`, { key: ada.key, body: { visibility: 'public' } })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts WHERE reply_to = ? AND visibility = 'public'`).get(u.id)).toEqual({ n: 4 })
    const late = (await reply(w, ben.key, String(u.id), 'late')).json.post
    expect(late.visibility).toBe('public')
    await w.call('PATCH', `/api/posts/${u.id}`, { key: ada.key, body: { visibility: 'unlisted' } })
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts WHERE reply_to = ? AND visibility = 'unlisted' AND unlisted_key IS NOT NULL`).get(u.id)).toEqual({ n: 5 })
  })
})

describe('changes that overlap', () => {
  /** A database with one public page (10) by ana and her reader bob, and a D1 that runs `during` just before the first batch (a write) goes through. */
  function race() {
    const { db, d1 } = openLocalD1()
    db.run(`INSERT INTO accounts (id, handle, name, created_at, status) VALUES (1, 'ana', 'Ana', 0, 'active'), (2, 'bob', 'Bob', 0, 'active')`)
    db.run(`INSERT INTO posts (id, account_id, kind, title, body, created_at) VALUES (10, 1, 'artifact', 'T', '', 0)`)
    const before = { fire: null as null | (() => Promise<unknown>) }
    const wrapped = {
      prepare: d1.prepare.bind(d1),
      batch: async (statements: any) => {
        const run = before.fire
        before.fire = null
        if (run) await run()
        return d1.batch(statements)
      },
    }
    return { db, d1, wrapped: wrapped as any, before }
  }
  const stored = (db: ReturnType<typeof openLocalD1>['db'], id: number) => db.query(`SELECT visibility, unlisted_key FROM posts WHERE id = ?`).get(id) as { visibility: string; unlisted_key: string | null }

  test('a reply that lands while its page is made unlisted is stored with an address, and its page can be opened by it', async () => {
    const { db, d1, wrapped, before } = race()
    before.fire = () => setVisibility(d1, 10, 'unlisted', 1)
    const made = await insertReply(wrapped, 2, '10', 'hi', 2)
    const row = stored(db, made.id)
    expect(row.visibility).toBe('unlisted')
    expect(row.unlisted_key).toMatch(KEY)
    expect(made.key).toBe(row.unlisted_key)
    expect(postAddress({ id: made.id, ...row } as any)).toBe(row.unlisted_key!)
    expect(await postById(d1, made.id)).toMatchObject({ visibility: 'unlisted', unlisted_key: row.unlisted_key })
  })

  test('the same for a reply to a reply', async () => {
    const { db, d1, wrapped, before } = race()
    const first = await insertReply(d1, 2, '10', 'first', 1)
    expect(stored(db, first.id).visibility).toBe('public')
    before.fire = () => setVisibility(d1, 10, 'unlisted', 2)
    const second = await insertReply(wrapped, 2, String(first.id), 'second', 3)
    expect(stored(db, first.id).visibility).toBe('unlisted')
    expect(stored(db, second.id).visibility).toBe('unlisted')
    expect(stored(db, second.id).unlisted_key).toMatch(KEY)
    expect(second.key).toBe(stored(db, second.id).unlisted_key)
  })

  test('a reply to a public page keeps no key, and says it has none', async () => {
    const { db, d1 } = race()
    const made = await insertReply(d1, 2, '10', 'hi', 2)
    expect(made.key).toBeNull()
    expect(stored(db, made.id)).toEqual({ visibility: 'public', unlisted_key: null })
  })

  test('two opposite changes at once leave the thread on the page\'s side, not the side the slower one asked for', async () => {
    const { db, d1 } = race()
    db.run(`UPDATE posts SET visibility = 'unlisted', unlisted_key = 'AAAAAAAAAAAAAAAAAAAAAA' WHERE id = 10`)
    db.run(`INSERT INTO posts (id, account_id, kind, body, reply_to, created_at, visibility, unlisted_key) VALUES (11, 2, 'text', 'r', 10, 1, 'unlisted', 'BBBBBBBBBBBBBBBBBBBBBB')`)
    // B (to public) updates the page, then A (to unlisted) runs whole, then B's thread passes run.
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => (release = resolve))
    let held = false
    const slow = {
      batch: d1.batch.bind(d1),
      prepare: (sql: string) => {
        const statement = d1.prepare(sql)
        if (!held && sql.includes('WITH RECURSIVE')) {
          held = true
          const bind = statement.bind.bind(statement)
          statement.bind = (...args: unknown[]) => {
            const bound = bind(...args)
            const all = bound.all.bind(bound)
            bound.all = async () => {
              await gate
              return all()
            }
            return bound
          }
        }
        return statement
      },
    }
    const toPublic = setVisibility(slow as any, 10, 'public', 5)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await setVisibility(d1, 10, 'unlisted', 6)
    release()
    await toPublic
    expect(stored(db, 10).visibility).toBe('unlisted')
    expect(stored(db, 11).visibility).toBe('unlisted')
  })

  test('a reply left public under an unlisted page names no parent: no crumb, and reply_to is null in the API', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key)
    const r = (await reply(w, ben.key, u.address)).json.post
    const number = numberOf(w, r.id)
    // The state the passes cannot always settle: the page unlisted and a reply public.
    w.sql.run(`UPDATE posts SET visibility = 'public' WHERE id = ?`, [number])
    const page = await w.get(`/p/${number}`)
    expect(page.status).toBe(200)
    expect(page.text).not.toContain(u.address)
    expect(page.text).not.toContain('In reply to')
    const api = await w.get(`/api/posts/${number}`)
    expect(api.json.post).toMatchObject({ id: number, type: 'reply', reply_to: null })
    expect(api.text).not.toContain(u.address)
    // An unlisted reply under a public page still points at its public parent, by number.
    const open = await w.page(ada.key, 'Open')
    const under = (await reply(w, ben.key, open)).json.post
    w.sql.run(`UPDATE posts SET visibility = 'unlisted', unlisted_key = 'CCCCCCCCCCCCCCCCCCCCCC' WHERE id = ?`, [under.id])
    expect((await w.get('/p/CCCCCCCCCCCCCCCCCCCCCC')).text).toContain(`href="/p/${open}"`)
    expect((await w.get('/api/posts/CCCCCCCCCCCCCCCCCCCCCC')).json.post.reply_to).toBe(open)
  })

  test('one post that cannot be addressed is left out of a list, and logged, and takes nothing else down', async () => {
    const { w, ada, ben } = await world()
    const good = await unlisted(w, ada.key, 'Good one')
    const bad = await unlisted(w, ada.key, 'Broken one')
    w.sql.run(`UPDATE posts SET unlisted_key = NULL WHERE id = ?`, [bad.id])
    const logged: string[] = []
    const real = console.error
    console.error = (...args: unknown[]) => void logged.push(args.join(' '))
    try {
      const mine = await w.get('/me/posts', { cookie: ada.cookie })
      expect(mine.status).toBe(200)
      expect(mine.text).toContain('Good one')
      expect(mine.text).not.toContain('Broken one')
      expect(mentions(mine.text, bad.id)).toBe(false)
      const api = await w.get('/api/people/ada/posts', { key: ada.key })
      expect(api.status).toBe(200)
      expect(api.json.posts.map((p: any) => p.id)).toEqual([good.address])
      // A like of the broken page notifies its person; the list of what they were told still opens.
      w.sql.run(`INSERT INTO notifications (recipient_id, actor_id, kind, post_id, created_at) VALUES (?, ?, 'like', ?, 1), (?, ?, 'like', ?, 2)`, [
        (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ada'`).get() as any).id, (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ben'`).get() as any).id, bad.id,
        (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ada'`).get() as any).id, (w.sql.query(`SELECT id FROM accounts WHERE handle = 'ben'`).get() as any).id, good.id,
      ])
      const notices = await w.get('/api/notifications', { key: ada.key })
      expect(notices.status).toBe(200)
      expect(notices.json.notifications.map((n: any) => n.post.id)).toEqual([good.address])
      expect((await w.get('/activity', { cookie: ada.cookie })).status).toBe(200)
    } finally {
      console.error = real
    }
    expect(logged.some((l) => l.includes(`post ${bad.id} is unlisted with no unlisted address`))).toBe(true)
    // The page itself is still an error, not a fall back to its number.
    void ben
  })
})

describe('MCP', () => {
  const call = (w: World, key: string, name: string, args: Record<string, unknown>) =>
    w.post('/mcp', { key, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } })
  const out = (res: Reply) => JSON.parse(res.json.result.content[0].text)

  test('post_page takes visibility, get_post and reply take the unlisted address, and set_visibility changes it', async () => {
    const { w, ada, ben } = await world()
    const made = out(await call(w, ada.key, 'post_page', { title: 'Via MCP', html: ARTIFACT_PAGE, visibility: 'unlisted' })).post
    expect(made).toMatchObject({ visibility: 'unlisted' })
    expect(made.id).toMatch(KEY)
    expect(out(await call(w, ben.key, 'get_post', { post_id: made.id, replies: true })).post.id).toBe(made.id)
    const said = out(await call(w, ben.key, 'reply', { post_id: made.id, text: 'hello' })).post
    expect(said).toMatchObject({ reply_to: made.id, visibility: 'unlisted' })
    expect(out(await call(w, ben.key, 'like', { post_id: made.id })).liked).toBe(true)
    const n = numberOf(w, made.id)
    const byNumber = await call(w, ben.key, 'get_post', { post_id: n })
    expect(byNumber.json.result.isError).toBe(true)
    expect(out(await call(w, ada.key, 'set_visibility', { post_id: made.id, visibility: 'public' })).post).toMatchObject({ visibility: 'public', id: n })
    expect(out(await call(w, ada.key, 'set_visibility', { post_id: n, visibility: 'unlisted' })).post.id).toMatch(KEY)
    const bad = await call(w, ada.key, 'set_visibility', { post_id: n, visibility: 'maybe' })
    expect(bad.json.result.isError).toBe(true)
    const noAddress = await call(w, ada.key, 'set_visibility', { post_id: 'nope', visibility: 'public' })
    expect(noAddress.json.result.isError).toBe(true)
  })
})

describe('moderation', () => {
  const report = (w: World, address: string | number, reason = 'Looks like a scam.') => w.post(`/api/posts/${address}/report`, { body: { reason }, ip: '203.0.113.50' })

  test('a reported unlisted page is in the queue by its address, marked, and the operator can hide and restore it without changing its visibility', async () => {
    const { w, boss, ada } = await world()
    const u = await unlisted(w, ada.key, 'Reported secret')
    expect((await report(w, u.address)).status).toBe(201)
    const queue = (await w.get('/moderation', { cookie: boss.cookie })).text
    expect(queue).toContain(`href="/p/${u.address}"`)
    expect(queue).toContain('Unlisted')
    expect(queue).toContain(`/moderation/posts/${u.address}/hide`)
    expect(mentions(queue, u.id)).toBe(false)
    // The operator opens it by that address.
    expect((await w.get(`/p/${u.address}`, { cookie: boss.cookie })).status).toBe(200)
    const hide = await w.form(`/moderation/posts/${u.address}/hide`, { reason: 'It is a scam.' }, { cookie: boss.cookie })
    expect(hide.headers.get('location')).toBe('/moderation?done=hidden#hidden')
    expect(column(w, u.id, 'status')).toBe('hidden')
    expect(column(w, u.id, 'visibility')).toBe('unlisted')
    expect((await w.get(`/p/${u.address}`)).status).toBe(404)
    expect((await w.artifact(`/a/${u.address}`)).status).toBe(404)
    const hidden = (await w.get('/moderation', { cookie: boss.cookie })).text
    expect(hidden).toContain(`/moderation/posts/${u.address}/restore`)
    expect(mentions(hidden, u.id)).toBe(false)
    const restore = await w.form(`/moderation/posts/${u.address}/restore`, { reason: 'Mistake.' }, { cookie: boss.cookie })
    expect(restore.headers.get('location')).toBe('/moderation?done=restored#hidden')
    // Back, and still unlisted: not on a list, and its number opens nothing.
    expect(column(w, u.id, 'status')).toBe('visible')
    expect(column(w, u.id, 'visibility')).toBe('unlisted')
    expect((await w.get(`/p/${u.address}`)).status).toBe(200)
    expect((await w.get(`/p/${u.id}`)).status).toBe(404)
    expect((await w.get('/latest')).text).not.toContain('Reported secret')
  })

  test('the hide field takes an unlisted address, a link to one, or a number', async () => {
    const { w, boss, ada } = await world()
    const a = await unlisted(w, ada.key, 'By address')
    const b = await unlisted(w, ada.key, 'By link')
    const c = await unlisted(w, ada.key, 'By number')
    for (const [post, target] of [[a, a.address], [b, `https://splown.test/p/${b.address}/`], [c, String(c.id)]] as const) {
      const res = await w.form('/moderation/hide', { post: target, reason: 'Testing the field.' }, { cookie: boss.cookie })
      expect(res.headers.get('location'), target).toBe('/moderation?done=hidden#hidden')
      expect(column(w, post.id, 'status')).toBe('hidden')
      expect(column(w, post.id, 'visibility')).toBe('unlisted')
    }
    const nothing = await w.form('/moderation/hide', { post: 'x'.repeat(22), reason: 'No such post.' }, { cookie: boss.cookie })
    expect(nothing.headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    const bad = await w.form('/moderation/hide', { post: 'not an address', reason: 'No such post.' }, { cookie: boss.cookie })
    expect(bad.status).toBe(400)
  })

  test('anyone but the operator still finds nothing at the moderation routes', async () => {
    const { w, ada, ben } = await world()
    const u = await unlisted(w, ada.key)
    expect((await w.form(`/moderation/posts/${u.address}/hide`, { reason: 'No right to.' }, { cookie: ben.cookie })).status).toBe(404)
    expect(column(w, u.id, 'status')).toBe('visible')
  })
})

describe('the migration', () => {
  test('applied over a database built from the earlier migrations, with rows in it, it changes no row and makes every one public', () => {
    const names = migrationNames()
    // This migration by name, not "the newest": a later one (0016) must not move what this test applies.
    const last = '0015_unlisted.sql'
    expect(names).toContain(last)
    const { db } = openLocalD1(names[names.indexOf(last) - 1]!)
    db.run(`INSERT INTO accounts (id, handle, name, bio, email, claimed_at, status, created_at) VALUES (1, 'ada', 'Ada', '', 'ada@example.org', 1, 'active', 1), (2, 'bob', 'Bob', '', NULL, NULL, 'active', 1)`)
    db.run(`INSERT INTO posts (id, account_id, kind, title, body, reply_to, status, created_at, standing) VALUES
      (1, 1, 'artifact', 'one', 'caption', NULL, 'visible', 5000, 12.5), (2, 1, 'artifact', 'two', '', NULL, 'hidden', 6000, 13.5),
      (3, 2, 'text', NULL, 'a reply', 1, 'visible', 7000, NULL), (4, 1, 'artifact', 'gone', '', NULL, 'deleted', 8000, NULL)`)
    db.run(`INSERT INTO likes (account_id, post_id, created_at) VALUES (2, 1, 9)`)
    const dump = () => db.query(`SELECT id, account_id, kind, title, body, link, reply_to, status, created_at, standing FROM posts ORDER BY id`).all()
    const before = dump()
    applyMigration(db, last)
    expect(dump()).toEqual(before)
    expect(db.query(`SELECT id, visibility, unlisted_key, public_at FROM posts ORDER BY id`).all()).toEqual([1, 2, 3, 4].map((id) => ({ id, visibility: 'public', unlisted_key: null, public_at: null })))
    expect(db.query(`SELECT COUNT(*) AS n FROM likes`).get()).toEqual({ n: 1 })
    // What the Worker deployed before it does still works: it names none of the new columns, and its page is public.
    db.run(`INSERT INTO posts (account_id, kind, title, body, created_at) VALUES (1, 'artifact', 'posted by the old Worker', '', 9000)`)
    expect(db.query(`SELECT visibility FROM posts WHERE title = 'posted by the old Worker'`).get()).toEqual({ visibility: 'public' })
    expect(db.query(`SELECT p.id FROM posts p INDEXED BY posts_by_standing WHERE p.reply_to IS NULL AND p.kind = 'artifact' AND p.status = 'visible' ORDER BY COALESCE(p.standing, p.created_at / 3600000.0) DESC LIMIT 5`).all()).toHaveLength(2)
    // The new ones: only 'public' and 'unlisted', and an address is held by one post.
    expect(() => db.run(`UPDATE posts SET visibility = 'secret' WHERE id = 1`)).toThrow()
    db.run(`UPDATE posts SET visibility = 'unlisted', unlisted_key = 'k' WHERE id = 1`)
    expect(() => db.run(`UPDATE posts SET unlisted_key = 'k' WHERE id = 2`)).toThrow()
    db.run(`UPDATE posts SET unlisted_key = NULL WHERE id = 1`)
    db.run(`UPDATE posts SET unlisted_key = NULL WHERE id = 2`)
  })
})

describe('no address is written by hand', () => {
  // A place that writes a post's number into a path leaks only for an unlisted post, so it never shows on a public one in a test.
  // Every address goes through `postAddress` (src/address.ts); the one number written as is, the sitemap's, lists public pages only.
  test('no source file builds /p/, /a/ or /t/ from an id', () => {
    const allowed = new Set(['sitemap.ts'])
    const found: string[] = []
    for (const file of readdirSync(new URL('../src/', import.meta.url)).filter((f) => f.endsWith('.ts'))) {
      const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
      for (const m of text.matchAll(/\/(?:p|a|t)\/\$\{[^}]*\b(?:id|post_id|postId|reply_to)\}/g)) if (!allowed.has(file)) found.push(`${file}: ${m[0]}`)
    }
    expect(found).toEqual([])
  })
})
