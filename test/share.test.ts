// The Share button (src/layout.ts shareControl, the `data-share` block of /app.js): on a post's page and on /me/posts, always the
// address `postAddress` writes on the app origin, never the request's own address; no script runs on the full-screen page.
import { describe, expect, test } from 'bun:test'
import { ARTIFACT_PAGE, harness, ORIGIN } from './harness'

const KEY = /^[A-Za-z0-9_-]{22}$/
/** The share controls in a page: each one's data-url, its data-title and its label. */
const controls = (text: string) =>
  [...text.matchAll(/<details class="share" data-share data-url="([^"]*)" data-title="([^"]*)"[^>]*>[\s\S]*?<span data-share-label>([^<]*)<\/span>/g)].map((m) => ({ url: m[1]!, title: m[2]!, label: m[3]! }))

async function world() {
  const w = harness({ multiplier: '1000' })
  const ada = await w.claimed('ada', 'ada@example.org')
  const ben = await w.claimed('ben', 'ben@example.org')
  const open = (await w.post('/api/posts', { key: ada.key, body: { title: 'Open one', html: ARTIFACT_PAGE } })).json.post.id as number
  const secret = (await w.post('/api/posts', { key: ada.key, body: { title: 'Secret one', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
  return { w, ada, ben, open, secret }
}

describe('the Share button on a post page', () => {
  test('a public page carries one, with its number on the app origin, its title, and the label Share', async () => {
    const { w, open } = await world()
    const res = await w.get(`/p/${open}`)
    expect(controls(res.text)).toEqual([{ url: `${ORIGIN}/p/${open}`, title: 'Open one by @ada on splown', label: 'Share' }])
    // It sits in the row with the like count and the reply count, and has a live region and the field the no-script and both-failed paths use.
    const start = res.text.indexOf('<div class="foot">')
    const foot = res.text.slice(start, res.text.indexOf('</div>', start))
    expect(foot.indexOf('data-share')).toBeGreaterThan(foot.indexOf('reply')) // after the counts
    expect(foot).toContain('role="status" aria-live="polite" data-share-live')
    expect(foot).toContain(`<input class="addr" type="text" readonly value="${ORIGIN}/p/${open}"`)
  })

  test('the address is the page\'s own, not the request\'s: a cursor, a query or a fragment-like tail is not in it', async () => {
    const { w, open } = await world()
    const res = await w.get(`/p/${open}?cursor=5&utm_source=x`)
    expect(controls(res.text).map((c) => c.url)).toEqual([`${ORIGIN}/p/${open}`])
  })

  test('an unlisted page shares its unlisted address, never its number, and its label says it is a link that is the key', async () => {
    const { w, secret } = await world()
    expect(secret).toMatch(KEY)
    const res = await w.get(`/p/${secret}`)
    expect(controls(res.text)).toEqual([{ url: `${ORIGIN}/p/${secret}`, title: 'Secret one by @ada on splown', label: 'Share unlisted link' }])
    expect(res.text).toContain('aria-label="The unlisted address of this page"')
  })

  test('a reply\'s own page carries one for the reply, public and unlisted', async () => {
    const { w, ben, open, secret } = await world()
    const r1 = (await w.post('/api/posts', { key: ben.key, body: { text: 'hello', reply_to: open } })).json.post.id as number
    const r2 = (await w.post('/api/posts', { key: ben.key, body: { text: 'psst', reply_to: secret } })).json.post.id as string
    expect(controls((await w.get(`/p/${r1}`)).text)).toEqual([{ url: `${ORIGIN}/p/${r1}`, title: 'Reply by @ben on splown', label: 'Share' }])
    expect(r2).toMatch(KEY)
    expect(controls((await w.get(`/p/${r2}`)).text)).toEqual([{ url: `${ORIGIN}/p/${r2}`, title: 'Reply by @ben on splown', label: 'Share unlisted link' }])
  })

  test('the full-screen page has no button and no script, and nothing here sets a Permissions-Policy that could block copying', async () => {
    const { w, open, secret } = await world()
    for (const address of [open, secret]) {
      const full = await w.get(`/p/${address}/full`)
      expect(full.text).not.toContain('data-share')
      expect(full.text).not.toContain('<script')
    }
    for (const path of [`/p/${open}`, `/p/${secret}`, '/me/posts']) expect((await w.get(path)).headers.get('permissions-policy'), path).toBeNull()
  })

  test('an unlisted address sits in no attribute of a measured page: only an unlisted page, which is never measured, carries it', async () => {
    const { w, ben, open, secret } = await world()
    await w.post('/api/posts', { key: ben.key, body: { text: 'psst', reply_to: secret } })
    const measuredPages = [`/p/${open}`, '/', '/latest', '/@ada']
    for (const path of measuredPages) {
      const text = (await w.get(path, { cookie: 'splown_welcomed=1' })).text
      expect(text, path).not.toContain(secret)
    }
    const unlistedPage = (await w.get(`/p/${secret}`)).text
    expect(unlistedPage).toContain(secret)
    expect(unlistedPage).not.toContain('splown-measure')
  })
})

describe('the Share button on /me/posts', () => {
  test('every visible row has the same control: an unlisted page shows its address open, a public one and a reply stay closed', async () => {
    const { w, ada, ben, open, secret } = await world()
    const mine = (await w.get('/me/posts', { cookie: ada.cookie })).text
    const rows = controls(mine)
    expect(rows.map((r) => r.url).sort()).toEqual([`${ORIGIN}/p/${open}`, `${ORIGIN}/p/${secret}`].sort())
    expect(rows.find((r) => r.url.endsWith(secret))!.label).toBe('Share unlisted link')
    expect(rows.find((r) => r.url.endsWith(`/${open}`))!.label).toBe('Share')
    expect(mine).toContain(`data-url="${ORIGIN}/p/${secret}" data-title="Secret one by @ada on splown" open>`)
    expect(mine).not.toContain(`data-url="${ORIGIN}/p/${open}" data-title="Open one by @ada on splown" open>`)
    // A reply of a person's own has one too.
    const rep = (await w.post('/api/posts', { key: ben.key, body: { text: 'mine', reply_to: open } })).json.post.id as number
    const theirs = (await w.get('/me/posts', { cookie: ben.cookie })).text
    expect(controls(theirs).map((r) => r.url)).toEqual([`${ORIGIN}/p/${rep}`])
  })
})

describe('/app.js', () => {
  test('holds the one handler: the server\'s data-url, the system sheet where there is one, the clipboard otherwise, the field when both fail', async () => {
    const { w } = await world()
    const js = (await w.get('/app.js')).text
    expect(js).toContain("querySelectorAll('[data-share]')")
    expect(js).toContain("getAttribute('data-url')")
    expect(js).toContain('navigator.share({ title: title, url: url })')
    expect(js).toContain('navigator.clipboard.writeText(url)')
    expect(js).toContain("said('Link copied')")
    expect(js).toContain('field.select()')
    // The address is never read from the page's own location by this handler.
    const block = js.slice(js.indexOf('// Share (src/layout.ts'), js.indexOf('// Signing out'))
    expect(block.length).toBeGreaterThan(500)
    expect(block).not.toContain('location')
  })
})
