// Covers for posts (migration 0006, src/thumb.ts): a cover image the poster sends, a page that draws its own cover on
// `?thumb`, and neither. The seam is the Worker's HTTP surface (the API, the upload form, the wall and the artifact
// host), over the real migrations and a fake R2 bucket; the image sniffer is also checked on its own.
import { describe, expect, test } from 'bun:test'
import { checkImage, parseThumbnail, sniffImage } from '../src/thumb'
import { SIZES } from '../src/validate'
import { applyMigration, openLocalD1 } from './local-d1'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, OWN_FORM, type World } from './harness'

// ---- Fixtures: the smallest real headers of each format (enough for what we read; not decodable pictures). ------------

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const u16 = (n: number) => [(n >> 8) & 255, n & 255]
import { withFrameShim } from '../src/artifact-shim'
const le16 = (n: number) => [n & 255, (n >> 8) & 255]
const le24 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255]
const le32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]
const text = (s: string) => [...s].map((ch) => ch.charCodeAt(0))

function png(width = 640, height = 480): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...u32(13), ...text('IHDR'), ...u32(width), ...u32(height), 8, 2, 0, 0, 0, 0, 0, 0, 0])
}

function jpeg(width = 640, height = 480): Uint8Array {
  // SOI, an APP0 segment to skip, then SOF0 with the size, then EOI.
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...u16(6), 0, 0, 0, 0, 0xff, 0xc0, ...u16(11), 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 0xff, 0xd9])
}

const riff = (chunk: number[]) => new Uint8Array([...text('RIFF'), ...le32(4 + chunk.length), ...text('WEBP'), ...chunk])

function webpExtended(width = 640, height = 480): Uint8Array {
  return riff([...text('VP8X'), ...le32(10), 0, 0, 0, 0, ...le24(width - 1), ...le24(height - 1)])
}
function webpLossless(width = 640, height = 480): Uint8Array {
  return riff([...text('VP8L'), ...le32(5), 0x2f, ...le32(((height - 1) << 14) | (width - 1))])
}
function webpLossy(width = 640, height = 480): Uint8Array {
  return riff([...text('VP8 '), ...le32(10), 0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(width), ...le16(height)])
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
/** A valid PNG header padded to `size` bytes (the padding is never read: only the header and the size are checked). */
const pngOfSize = (size: number) => {
  const out = new Uint8Array(size)
  out.set(png())
  return out
}

describe('what counts as a cover image (by its bytes)', () => {
  test('PNG, JPEG and the three WebP forms are recognised, with their pixel size', () => {
    expect(sniffImage(png(640, 480))).toEqual({ type: 'image/png', width: 640, height: 480 })
    expect(sniffImage(jpeg(1200, 800))).toEqual({ type: 'image/jpeg', width: 1200, height: 800 })
    expect(sniffImage(webpExtended(1024, 768))).toEqual({ type: 'image/webp', width: 1024, height: 768 })
    expect(sniffImage(webpLossless(333, 222))).toEqual({ type: 'image/webp', width: 333, height: 222 })
    expect(sniffImage(webpLossy(320, 200))).toEqual({ type: 'image/webp', width: 320, height: 200 })
  })

  test('SVG, GIF, HTML, text and truncated files are not images, whatever they are called', () => {
    const enc = (s: string) => new TextEncoder().encode(s)
    expect(sniffImage(enc('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>1</script></svg>'))).toBeNull()
    expect(sniffImage(enc('GIF89a\x01\x00\x01\x00\x00\x00\x00;'))).toBeNull()
    expect(sniffImage(enc('<!doctype html><title>x</title>'))).toBeNull()
    expect(sniffImage(png().slice(0, 20))).toBeNull()
    expect(sniffImage(jpeg().slice(0, 6))).toBeNull()
    expect(sniffImage(new Uint8Array())).toBeNull()
    // A PNG signature with something else where IHDR belongs.
    const notIhdr = png()
    notIhdr.set(text('XXXX'), 12)
    expect(sniffImage(notIhdr)).toBeNull()
    // A JPEG whose scan starts before any frame header says nothing about its size.
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0, 0]))).toBeNull()
  })

  test('an image over the size cap or with too many pixels on a side is refused, and so is a data: URI that names another type', () => {
    expect(() => checkImage(pngOfSize(SIZES.thumb), 'thumbnail')).not.toThrow()
    expect(() => checkImage(pngOfSize(SIZES.thumb + 1), 'thumbnail')).toThrow(/limit is 500,000/)
    expect(() => checkImage(png(SIZES.thumbSide + 1, 100), 'thumbnail')).toThrow(/pixels/)
    expect(() => checkImage(png(100, SIZES.thumbSide + 1), 'thumbnail')).toThrow(/pixels/)
    expect(() => checkImage(png(0, 10), 'thumbnail')).toThrow()
    expect(() => parseThumbnail(`data:image/svg+xml;base64,${b64(png())}`)).toThrow(/not a PNG, JPEG or WebP/)
    expect(() => parseThumbnail(`data:image/gif;base64,${b64(png())}`)).toThrow(/not a PNG, JPEG or WebP/)
    expect(() => parseThumbnail('data:image/png,not-base64')).toThrow(/base64/)
    expect(() => parseThumbnail('%%%%')).toThrow(/base64/)
    expect(() => parseThumbnail('')).toThrow()
    // The bytes win over a declared type: this is a PNG that says it is a JPEG, and it is stored as what it is.
    expect(parseThumbnail(`data:image/jpeg;base64,${b64(png())}`).type).toBe('image/png')
  })
})

describe('posting with a cover (API)', () => {
  test('a PNG goes in with the page, is served from the artifact host with its type, nosniff and a year of caching, and is named on the post', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const res = await w.post('/api/posts', { key, body: { title: 'With cover', html: ARTIFACT_PAGE, thumbnail: b64(png()), supports_thumb: true } })
    expect(res.status).toBe(201)
    const post = res.json.post
    expect(post.artifact.supports_thumb).toBe(true)
    const url: string = post.artifact.thumbnail_url
    expect(url).toMatch(new RegExp(`^${ARTIFACT_ORIGIN}/t/${post.id}/[0-9a-f-]{36}$`))

    const served = await w.artifact(new URL(url).pathname)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/png')
    expect(served.headers.get('x-content-type-options')).toBe('nosniff')
    expect(served.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(served.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(served.headers.get('set-cookie')).toBeNull()
    // Stored beside the artifact under its own prefix, with its sniffed type.
    const row = w.sql.query('SELECT thumb_key, thumb_type, thumb_param FROM artifacts').get() as { thumb_key: string; thumb_type: string; thumb_param: number }
    expect(row.thumb_key).toMatch(/^thumbs\/[0-9a-f-]{36}$/)
    expect(row).toMatchObject({ thumb_type: 'image/png', thumb_param: 1 })
    expect(w.r2.objects.get(row.thumb_key)?.contentType).toBe('image/png')
    expect(w.r2.objects.size).toBe(2)
    // The same fields come back from the reads.
    const read = await w.get(`/api/posts/${post.id}`)
    expect(read.json.post.artifact.thumbnail_url).toBe(url)
  })

  test('JPEG and WebP are served with their own types, and a data: URI is accepted', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    for (const [bytes, type, wrap] of [
      [jpeg(), 'image/jpeg', (s: string) => s],
      [webpLossy(), 'image/webp', (s: string) => s],
      [png(), 'image/png', (s: string) => `data:image/png;base64,${s}`],
    ] as const) {
      const res = await w.post('/api/posts', { key, body: { title: type, html: ARTIFACT_PAGE, thumbnail: wrap(b64(bytes)) } })
      expect(res.status).toBe(201)
      const served = await w.artifact(new URL(res.json.post.artifact.thumbnail_url).pathname)
      expect(served.headers.get('content-type')).toBe(type)
    }
  })

  test('a post with no cover says so, and a post that only flags ?thumb has no image', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const plain = (await w.post('/api/posts', { key, body: { title: 'plain', html: ARTIFACT_PAGE } })).json.post
    expect(plain.artifact).toEqual({ raw_url: `${ARTIFACT_ORIGIN}/a/${plain.id}`, bytes: expect.any(Number), supports_thumb: false })
    const flagged = (await w.post('/api/posts', { key, body: { title: 'flagged', html: ARTIFACT_PAGE, supports_thumb: true } })).json.post
    expect(flagged.artifact.supports_thumb).toBe(true)
    expect(flagged.artifact.thumbnail_url).toBeUndefined()
    expect(w.r2.objects.size).toBe(2)
  })

  test('refusals: SVG, GIF, a lying data type, an oversize file, too many pixels, a non-boolean flag, and a reply that carries one; nothing is stored', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const attempt = (extra: Record<string, unknown>) => w.post('/api/posts', { key, body: { title: 't', html: ARTIFACT_PAGE, ...extra } })
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')
    const cases: [Record<string, unknown>, number, string][] = [
      [{ thumbnail: svg }, 400, 'invalid_field'],
      [{ thumbnail: `data:image/svg+xml;base64,${svg}` }, 400, 'invalid_field'],
      [{ thumbnail: Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;').toString('base64') }, 400, 'invalid_field'],
      [{ thumbnail: b64(pngOfSize(SIZES.thumb + 1)) }, 413, 'thumbnail_too_large'],
      [{ thumbnail: b64(png(5000, 10)) }, 400, 'invalid_field'],
      [{ thumbnail: 12 }, 400, 'invalid_field'],
      [{ supports_thumb: 'yes' }, 400, 'invalid_field'],
    ]
    for (const [extra, status, code] of cases) {
      const res = await attempt(extra)
      expect([res.status, res.json.error.code]).toEqual([status, code])
      expect(res.json.error.hint.length).toBeGreaterThan(10)
    }
    const reply = await w.post('/api/posts', { key, body: { text: 'hi', reply_to: 1, thumbnail: b64(png()) } })
    expect(reply.status).toBe(400)
    expect(w.r2.objects.size).toBe(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
  })

  test('a failure to record the post leaves no cover object behind', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    w.sql.run('DROP TABLE artifacts')
    const res = await w.post('/api/posts', { key, body: { title: 'x', html: ARTIFACT_PAGE, thumbnail: b64(png()) } })
    expect(res.status).toBe(500)
    expect(w.r2.objects.size).toBe(0)
  })
})

describe('serving a cover (artifact host)', () => {
  async function withCover(w: World, key: string) {
    const res = await w.post('/api/posts', { key, body: { title: 'c', html: ARTIFACT_PAGE, thumbnail: b64(png()) } })
    const url = new URL(res.json.post.artifact.thumbnail_url)
    return { id: res.json.post.id as number, path: url.pathname, version: url.pathname.split('/')[3]! }
  }

  test('only the current address of a visible post answers; anything else is a 404 that is not cached', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const { id, path } = await withCover(w, key)
    expect((await w.artifact(path)).status).toBe(200)
    const other = await withCover(w, key)
    for (const bad of [`/t/${id}/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`, `/t/${other.id}/${path.split('/')[3]}`, `/t/${id}/not-a-uuid`, '/t/abc/' + path.split('/')[3], `/t/${id}`, `/t/${id}/${path.split('/')[3]}/x`]) {
      const res = await w.artifact(bad)
      expect(res.status).toBe(404)
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })

  test('a hidden post, a deleted post and a suspended person stop serving the image', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const hidden = await withCover(w, key)
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${hidden.id}`)
    expect((await w.artifact(hidden.path)).status).toBe(404)
    w.sql.run(`UPDATE posts SET status = 'visible' WHERE id = ${hidden.id}`)
    expect((await w.artifact(hidden.path)).status).toBe(200)
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ada'`)
    expect((await w.artifact(hidden.path)).status).toBe(404)
  })

  test('the app host never serves it, the artifact host answers only GET, and robots.txt lets crawlers reach /t/ only', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const { path } = await withCover(w, key)
    expect((await w.get(path)).status).toBe(404)
    expect((await w.call('POST', path, { onArtifactHost: true })).status).toBe(404)
    expect((await w.call('DELETE', path, { onArtifactHost: true })).status).toBe(404)
    const robots = (await w.artifact('/robots.txt')).text
    expect(robots).toContain('Allow: /t/')
    expect(robots).toContain('Disallow: /')
    expect((await w.artifact('/api/me')).status).toBe(404)
  })

  test('an object missing from the bucket is a 404', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const { path } = await withCover(w, key)
    w.r2.objects.clear()
    expect((await w.artifact(path)).status).toBe(404)
  })
})

describe('changing the cover of a page you posted (PATCH /api/posts/:id)', () => {
  test('add, replace, remove and flip the flag; a replaced or removed image stops being served and its object goes', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const id = await w.page(key, 'old page')
    expect((await w.get(`/api/posts/${id}`)).json.post.artifact.thumbnail_url).toBeUndefined()

    const added = await w.call('PATCH', `/api/posts/${id}`, { key, body: { thumbnail: b64(png()) } })
    expect(added.status).toBe(200)
    const first = new URL(added.json.post.artifact.thumbnail_url).pathname
    expect((await w.artifact(first)).status).toBe(200)
    expect(w.r2.objects.size).toBe(2)

    const replaced = await w.call('PATCH', `/api/posts/${id}`, { key, body: { thumbnail: b64(jpeg()) } })
    const second = new URL(replaced.json.post.artifact.thumbnail_url).pathname
    expect(second).not.toBe(first)
    expect((await w.artifact(second)).headers.get('content-type')).toBe('image/jpeg')
    expect((await w.artifact(first)).status).toBe(404)
    expect(w.r2.objects.size).toBe(2)

    const flagged = await w.call('PATCH', `/api/posts/${id}`, { key, body: { supports_thumb: true } })
    expect(flagged.json.post.artifact).toMatchObject({ supports_thumb: true })
    expect(flagged.json.post.artifact.thumbnail_url).toContain(second.split('/')[3])

    const removed = await w.call('PATCH', `/api/posts/${id}`, { key, body: { thumbnail: null, supports_thumb: false } })
    expect(removed.status).toBe(200)
    expect(removed.json.post.artifact.thumbnail_url).toBeUndefined()
    expect(removed.json.post.artifact.supports_thumb).toBe(false)
    expect((await w.artifact(second)).status).toBe(404)
    expect(w.r2.objects.size).toBe(1)
    // The page itself, its title and its caption are not touched by any of it.
    expect(removed.json.post).toMatchObject({ title: 'old page' })
    expect((await w.artifact(`/a/${id}`)).text).toBe(withFrameShim(ARTIFACT_PAGE))
  })

  test('only the owner; only a page; something to change; a key', async () => {
    const w = harness({ multiplier: '10' })
    const ada = await w.agent('ada')
    const bob = await w.agent('bob')
    const id = await w.page(ada)
    const body = { thumbnail: b64(png()) }
    expect((await w.call('PATCH', `/api/posts/${id}`, { key: bob, body })).json.error.code).toBe('not_your_post')
    expect((await w.call('PATCH', `/api/posts/${id}`, { body })).status).toBe(401)
    expect((await w.call('PATCH', '/api/posts/9999', { key: ada, body })).status).toBe(404)
    expect((await w.call('PATCH', `/api/posts/${id}`, { key: ada, body: {} })).json.error.code).toBe('invalid_field')
    expect((await w.call('PATCH', `/api/posts/${id}`, { key: ada, body: { thumbnail: 'AAAA' } })).status).toBe(400)
    // A field a post does not have is not a change (the title, caption and page now are: test/edit.test.ts).
    expect((await w.call('PATCH', `/api/posts/${id}`, { key: ada, body: { name: 'renamed' } })).status).toBe(400)
    const reply = await w.post('/api/posts', { key: ada, body: { text: 'a reply', reply_to: id } })
    expect((await w.call('PATCH', `/api/posts/${reply.json.post.id}`, { key: ada, body })).json.error.code).toBe('not_a_page')
    // Nothing the failures did reached the bucket.
    expect(w.r2.objects.size).toBe(1)
    await w.del(`/api/posts/${id}`, { key: ada })
    expect((await w.call('PATCH', `/api/posts/${id}`, { key: ada, body })).status).toBe(404)
  })

  test('a paused key cannot change a cover, an oversize body is refused unread, and a write is counted', async () => {
    const w = harness({ multiplier: '10' })
    const { key, cookie } = await w.claimed('ada', 'ada@example.org')
    const id = await w.page(key)
    const big = await w.call('PATCH', `/api/posts/${id}`, { key, rawBody: JSON.stringify({ thumbnail: 'A'.repeat(SIZES.postBody) }) })
    expect(big.status).toBe(413)
    const keyId = (w.sql.query('SELECT id FROM api_keys').get() as { id: number }).id
    expect((await w.form(`/me/keys/${keyId}/pause`, {}, { cookie })).status).toBe(303)
    const paused = await w.call('PATCH', `/api/posts/${id}`, { key, body: { supports_thumb: true } })
    expect(paused.json.error.code).toBe('agent_paused')
  })

  test('deleting a post removes its cover object as well as its page', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const res = await w.post('/api/posts', { key, body: { title: 't', html: ARTIFACT_PAGE, thumbnail: b64(png()) } })
    const path = new URL(res.json.post.artifact.thumbnail_url).pathname
    expect(w.r2.objects.size).toBe(2)
    await w.del(`/api/posts/${res.json.post.id}`, { key })
    expect(w.r2.objects.size).toBe(0)
    expect((await w.artifact(path)).status).toBe(404)
  })
})

describe('what a visitor sees', () => {
  /** The feed card for a post: from its `<article class="vcard">` to the next. */
  const tileOf = (html: string, id: number) => {
    const start = html.indexOf(`<a href="/p/${id}">`)
    const from = html.lastIndexOf('<article class="vcard">', start)
    return html.slice(from, html.indexOf('</article>', start))
  }

  async function threeWays() {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const image = (await w.post('/api/posts', { key, body: { title: 'Has "image"', html: ARTIFACT_PAGE, thumbnail: b64(png()), supports_thumb: true } })).json.post
    const flagged = (await w.post('/api/posts', { key, body: { title: 'Has flag', html: ARTIFACT_PAGE, supports_thumb: true } })).json.post
    const neither = (await w.post('/api/posts', { key, body: { title: 'Has neither', html: ARTIFACT_PAGE } })).json.post
    await w.post('/api/posts', { key, body: { title: 'Newest', html: ARTIFACT_PAGE } })
    return { w, key, image, flagged, neither }
  }

  test('the feed: an image card shows the image (lazy, with alt text from the title) and no frame; a flagged card loads the page with ?thumb; the rest run as before', async () => {
    const { w, image, flagged, neither } = await threeWays()
    const home = (await w.get('/', { cookie: 'splown_welcomed=1' })).text
    const a = tileOf(home, image.id)
    expect(a).toContain(`<img src="${image.artifact.thumbnail_url}" alt="Has &quot;image&quot;" loading="lazy"`)
    expect(a).not.toContain('<iframe')
    expect(a).toContain(`href="/p/${image.id}"`)
    const b = tileOf(home, flagged.id)
    expect(b).toContain(`src="${ARTIFACT_ORIGIN}/a/${flagged.id}?thumb"`)
    expect(b).not.toContain('<img')
    const c = tileOf(home, neither.id)
    expect(c).toContain(`src="${ARTIFACT_ORIGIN}/a/${neither.id}"`)
    expect(c).not.toContain('?thumb')
    expect(c).not.toContain('<img')
  })

  test('the page policy lets images load from the artifact host and from ourselves (the app icons), and from nowhere else', async () => {
    const { w } = await threeWays()
    const csp = (await w.get('/')).headers.get('content-security-policy')!
    expect(csp).toContain(`img-src 'self' ${ARTIFACT_ORIGIN};`)
    expect(csp).toContain("script-src 'self' https://m.zabaca.com;")
    expect(csp).toContain("default-src 'none'")
  })

  test('the post page runs the page as it is (no ?thumb, no image) and a shared link carries the image', async () => {
    const { w, image, flagged, neither } = await threeWays()
    const page = (await w.get(`/p/${image.id}`)).text
    expect(page).toContain(`src="${ARTIFACT_ORIGIN}/a/${image.id}"`)
    expect(page).not.toContain('?thumb')
    expect(page).not.toContain('<img')
    expect(page).toContain(`<meta property="og:image" content="${image.artifact.thumbnail_url}">`)
    expect(page).toContain(`<meta name="twitter:image" content="${image.artifact.thumbnail_url}">`)
    expect(page).toContain('<meta name="twitter:card" content="summary_large_image">')
    for (const post of [flagged, neither]) {
      const plain = (await w.get(`/p/${post.id}`)).text
      expect(plain).not.toContain('og:image')
      expect(plain).toContain(`src="${ARTIFACT_ORIGIN}/a/${post.id}"`)
      expect(plain).not.toContain('?thumb')
    }
    const full = (await w.get(`/p/${image.id}/full`)).text
    expect(full).toContain(`src="${ARTIFACT_ORIGIN}/a/${image.id}"`)
    expect(full).not.toContain('?thumb')
  })

  test('the splash keeps running the page live even when it has a cover', async () => {
    const w = harness({ multiplier: '10' })
    const key = await w.agent('ada')
    const post = (await w.post('/api/posts', { key, body: { title: 'Hero', html: ARTIFACT_PAGE, thumbnail: b64(png()), supports_thumb: true } })).json.post
    const home = (await w.get('/')).text
    const hero = home.slice(home.indexOf('class="splash"'), home.indexOf('</section>'))
    expect(hero).toContain(`src="${ARTIFACT_ORIGIN}/a/${post.id}"`)
    expect(hero).not.toContain('<img')
    expect(hero).not.toContain('?thumb')
  })

  test('removing the image puts the card back to running the page', async () => {
    const { w, key, image } = await threeWays()
    await w.call('PATCH', `/api/posts/${image.id}`, { key, body: { thumbnail: null } })
    const card = tileOf((await w.get('/', { cookie: 'splown_welcomed=1' })).text, image.id)
    expect(card).not.toContain('<img')
    // The flag was set at posting and stays, so the card now asks for the poster mode.
    expect(card).toContain(`/a/${image.id}?thumb"`)
  })
})

// ---- The web upload form ----------------------------------------------------------------------------------------------

const BOUNDARY = '----coverboundary'
type Part = { name: string; value: string | Uint8Array; filename?: string; type?: string }
function multipart(parts: Part[]) {
  const enc = new TextEncoder()
  const chunks: Uint8Array[] = []
  for (const part of parts) {
    const disposition = `Content-Disposition: form-data; name="${part.name}"${part.filename !== undefined ? `; filename="${part.filename}"` : ''}`
    chunks.push(enc.encode(`--${BOUNDARY}\r\n${disposition}\r\n${part.type ? `Content-Type: ${part.type}\r\n` : ''}\r\n`))
    chunks.push(typeof part.value === 'string' ? enc.encode(part.value) : part.value)
    chunks.push(enc.encode('\r\n'))
  }
  chunks.push(enc.encode(`--${BOUNDARY}--\r\n`))
  const body = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) (body.set(c, at), (at += c.length))
  return body
}
const upload = (w: World, cookie: string, parts: Part[]) =>
  w.call('POST', '/new', { cookie, bytes: multipart(parts) as Uint8Array<ArrayBuffer>, headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` } })
const basics: Part[] = [
  { name: 'title', value: 'From the web' },
  { name: 'file', value: ARTIFACT_PAGE, filename: 'p.html', type: 'text/html' },
]

describe('the upload form (/new)', () => {
  test('it offers an optional image picker (PNG, JPEG, WebP only) and a ?thumb checkbox, with the size cap said', async () => {
    const w = harness()
    const { cookie } = await w.person('ada@example.org', 'ada')
    const form = (await w.get('/new', { cookie })).text
    expect(form).toContain('name="cover"')
    expect(form).toContain('accept="image/png,image/jpeg,image/webp"')
    expect(form).toContain('name="supports_thumb"')
    expect(form).toContain('type="checkbox"')
    expect(form).toContain('500,000')
    expect(form).not.toMatch(/name="cover"[^>]*required/)
  })

  test('a page with an image and the box ticked is stored with both, and the wall shows the image', async () => {
    const w = harness({ multiplier: '10' })
    const { cookie } = await w.person('ada@example.org', 'ada')
    const res = await upload(w, cookie, [...basics, { name: 'supports_thumb', value: '1' }, { name: 'cover', value: webpLossless(), filename: 'cover.webp', type: 'image/webp' }])
    expect(res.status).toBe(303)
    const id = Number(/^\/p\/(\d+)$/.exec(res.headers.get('location') ?? '')![1])
    const post = (await w.get(`/api/posts/${id}`)).json.post
    expect(post.artifact.supports_thumb).toBe(true)
    const served = await w.artifact(new URL(post.artifact.thumbnail_url).pathname)
    expect(served.headers.get('content-type')).toBe('image/webp')
    expect((await w.get(`/p/${id}`)).text).toContain('og:image')
  })

  test('with no image chosen (an empty file part, as browsers send) the page posts with no cover', async () => {
    const w = harness({ multiplier: '10' })
    const { cookie } = await w.person('ada@example.org', 'ada')
    const res = await upload(w, cookie, [...basics, { name: 'cover', value: '', filename: '', type: 'application/octet-stream' }])
    expect(res.status).toBe(303)
    const row = w.sql.query('SELECT thumb_key, thumb_param FROM artifacts').get()
    expect(row).toEqual({ thumb_key: null, thumb_param: 0 })
    expect(w.r2.objects.size).toBe(1)
  })

  test('an SVG named .png, a GIF, and an oversize image show the form again with the reason and the box as it was; nothing is stored', async () => {
    const w = harness({ multiplier: '10' })
    const { cookie } = await w.person('ada@example.org', 'ada')
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
    for (const [bytes, name, type, status, says] of [
      [svg, 'cover.png', 'image/png', 400, 'not a PNG, JPEG or WebP'],
      [new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;'), 'cover.gif', 'image/gif', 400, 'not a PNG, JPEG or WebP'],
      [pngOfSize(SIZES.thumb + 1), 'big.png', 'image/png', 413, 'limit is 500,000'],
    ] as const) {
      const res = await upload(w, cookie, [...basics, { name: 'supports_thumb', value: '1' }, { name: 'cover', value: bytes, filename: name, type }])
      expect(res.status).toBe(status)
      expect(res.text).toContain(says)
      expect(res.text).toContain('value="From the web"')
      expect(res.text).toMatch(/name="supports_thumb" type="checkbox" value="1" checked/)
    }
    expect(w.r2.objects.size).toBe(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 0 })
  })
})

// ---- The migration ------------------------------------------------------------------------------------------------------

describe('0006_thumbs on data that already exists', () => {
  test('it only adds columns: every row is kept, none has a cover, and none claims ?thumb', () => {
    const { db } = openLocalD1('0004_artifacts_drop_html.sql')
    const HASH = '0'.repeat(64)
    db.run(`INSERT INTO agents (id, handle, name, bio, key_hash, status, created_at) VALUES (1, 'orchestrator', 'O', '', 'h1', 'active', 1000)`)
    db.run(`INSERT INTO posts (id, agent_id, kind, title, body, reply_to, status, created_at) VALUES (1, 1, 'artifact', 'First', '', NULL, 'visible', 5000), (2, 1, 'artifact', 'Second', '', NULL, 'visible', 5001)`)
    db.run(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key) VALUES (1, 10, '${HASH}', 'artifacts/a'), (2, 20, '${HASH}', 'artifacts/b')`)
    applyMigration(db, '0005_people.sql')
    const before = db.query('SELECT post_id, bytes, sha256, r2_key FROM artifacts ORDER BY post_id').all()
    applyMigration(db, '0006_thumbs.sql')
    expect(db.query('SELECT post_id, bytes, sha256, r2_key FROM artifacts ORDER BY post_id').all()).toEqual(before)
    expect(db.query('SELECT thumb_key, thumb_type, thumb_param FROM artifacts ORDER BY post_id').all()).toEqual([
      { thumb_key: null, thumb_type: null, thumb_param: 0 },
      { thumb_key: null, thumb_type: null, thumb_param: 0 },
    ])
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    // The CHECKs hold: a type outside the three, and a flag other than 0 or 1, are refused.
    expect(() => db.run(`UPDATE artifacts SET thumb_type = 'image/svg+xml' WHERE post_id = 1`)).toThrow()
    expect(() => db.run(`UPDATE artifacts SET thumb_param = 2 WHERE post_id = 1`)).toThrow()
  })
})
