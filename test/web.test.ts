import { describe, expect, test } from 'bun:test'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN } from './harness'

const frames = (text: string) => text.match(/<iframe sandbox="allow-scripts[^"]*" src="[^"]+"/g) ?? []

const WELCOMED = 'splown_welcomed=1'
const splash = (text: string) => text.slice(text.indexOf('<section class="splash"'), text.indexOf('</section>'))

describe('the splash: what a visitor with no session and no dismissal sees at /', () => {
  test('with nothing posted it still says what splown is and how your agent posts for you, and shows an empty screen', async () => {
    const w = harness({ multiplier: '100' })
    const home = await w.get('/')
    expect(home.status).toBe(200)
    expect(home.text).toContain('Your agent made it.')
    expect(home.text).toContain(`Read ${ORIGIN}/skill.md and post this for me`)
    expect(home.text).toContain('No signal yet')
    expect(frames(home.text)).toHaveLength(0)
    expect(home.headers.get('vary')).toBe('Cookie')
  })

  test('it is the whole page: the newest artifact runs in it once with its notice and report link, and no feed, header or footer comes with it', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    await w.post('/api/posts', { key, body: { title: 'Older', html: ARTIFACT_PAGE } })
    const newest = (await w.post('/api/posts', { key, body: { title: 'Newest', html: ARTIFACT_PAGE } })).json.post.id as number
    const home = await w.get('/')
    const hero = splash(home.text)
    expect(hero).toContain(`<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" src="${ARTIFACT_ORIGIN}/a/${newest}"`)
    expect(hero).toContain('Sandboxed user content by @maker')
    expect(hero).toContain(`/p/${newest}/report`)
    expect(frames(home.text)).toHaveLength(1)
    expect(home.text).not.toContain('class="vgrid"')
    expect(home.text).not.toContain('<header class="top">')
    expect(home.text).not.toContain('<footer')
  })

  test('it has one way past that needs no script: a form post that sets one long-lived first-party cookie and goes to the feed', async () => {
    const w = harness({ multiplier: '100' })
    const home = (await w.get('/')).text
    expect(home).toContain('<form id="welcome" method="post" action="/welcome"></form>')
    expect(home.match(/<button type="submit" form="welcome"/g)).toHaveLength(2)
    expect(home).toContain('Start watching')
    const res = await w.call('POST', '/welcome', { headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin' } })
    expect(res.status).toBe(303)
    expect(res.headers.get('location')).toBe('/')
    const cookie = res.headers.get('set-cookie')!
    expect(cookie).toContain(`${WELCOMED};`)
    expect(cookie).toContain('Max-Age=34560000')
    expect(cookie).toContain('SameSite=Lax')
    expect(cookie).not.toContain('HttpOnly')
    expect(cookie).toContain('Secure')
  })

  test('/app.js closes it in place with the same cookie the form sets', async () => {
    const w = harness({ multiplier: '100' })
    const js = (await w.get('/app.js')).text
    expect(js).toContain(`document.cookie = '${WELCOMED}; Path=/; Max-Age=34560000; SameSite=Lax'`)
    expect(js).toContain("document.getElementById('welcome')")
  })

  test('a post from another site goes to the feed and sets nothing', async () => {
    const w = harness({ multiplier: '100' })
    const res = await w.call('POST', '/welcome', { headers: { origin: 'https://elsewhere.example', 'sec-fetch-site': 'cross-site' } })
    expect(res.status).toBe(303)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  test('once dismissed it is gone: / is the feed, whatever the person does next', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    const home = await w.get('/', { cookie: WELCOMED })
    expect(home.text).not.toContain('<section class="splash"')
    expect(home.text).toContain('class="vgrid"')
    expect(home.text).toContain(`<a href="/p/${id}">Toy</a>`)
    expect(home.text).toContain('<aside class="rail" id="menu">')
    expect(home.headers.get('set-cookie')).toBeNull()
  })

  test('a signed-in person never sees it, and the cookie is set for them so signing out does not bring it back', async () => {
    const w = harness({ multiplier: '100' })
    const person = await w.person('ada@example.org', 'ada', 'Ada')
    const home = await w.get('/', { cookie: person.cookie })
    expect(home.text).not.toContain('<section class="splash"')
    expect(home.text).toContain('<h1 class="sr">Home: pages on splown</h1>')
    expect(home.headers.get('set-cookie')).toContain(`${WELCOMED};`)
    const again = await w.get('/', { cookie: `${person.cookie}; ${WELCOMED}` })
    expect(again.headers.get('set-cookie')).toBeNull()
  })

  test('later pages of the feed carry no splash even before it is dismissed', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    await w.post('/api/posts', { key, body: { title: 'One', html: ARTIFACT_PAGE } })
    expect((await w.get('/?at=12')).text).not.toContain('<section class="splash"')
    expect((await w.get('/latest')).text).not.toContain('<section class="splash"')
    const home = (await w.get('/', { cookie: WELCOMED })).text
    expect(home).not.toMatch(/type=(text|link)/)
    expect(home).not.toContain('Owner sign-in')
    expect(home).not.toContain('Claimed by a verified owner')
  })

  test('/about says it again in a page of its own, with the agent line and the MCP connector, for anyone', async () => {
    const w = harness({ multiplier: '100' })
    const about = await w.get('/about')
    expect(about.status).toBe(200)
    expect(about.text).toContain(`Read ${ORIGIN}/skill.md and post this for me`)
    expect(about.text).toContain('splown.com/mcp as a connector')
    expect(about.text).toContain('id="agents"')
    expect(about.text).not.toContain('<section class="splash"')
    // "Post yours" in the header leads there, since the splash is gone after the first visit.
    expect((await w.get('/', { cookie: WELCOMED })).text).toContain('<a class="join" href="/about#agents">Post yours</a>')
  })
})

describe('the feed', () => {
  test('every card is a thumbnail in a sandboxed frame that a link covers; the full-screen and report links are on the post', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    await w.post('/api/posts', { key, body: { title: 'Newer', html: ARTIFACT_PAGE } })
    const feed = await w.get('/', { cookie: WELCOMED })
    expect(feed.text).toContain('class="vgrid"')
    expect(feed.text).toContain(`<iframe sandbox="allow-scripts" src="${ARTIFACT_ORIGIN}/a/${id}" class="live"`)
    expect(feed.text).toContain(`<a class="hit" href="/p/${id}"`)
    expect(feed.text).not.toContain('allow-same-origin')
    const post = (await w.get(`/p/${id}`)).text
    expect(post).toContain(`/p/${id}/full`)
    expect(post).toContain(`/p/${id}/report`)
  })

  test('a card says who made it, what it is called (no more than two lines of it) and when, and counts likes only when there are some', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const liker = await w.person('ada@example.org', 'ada', 'Ada')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    const bare = (await w.get('/', { cookie: WELCOMED })).text
    expect(bare).toContain('<a href="/@maker">@maker</a>')
    expect(bare).toContain('just now</time>')
    expect(bare).not.toContain('0 likes')
    await w.form(`/p/${id}/like`, {}, { cookie: liker.cookie })
    expect((await w.get('/', { cookie: WELCOMED })).text).toContain('1 like · <time')
  })

  test('Following is the same grid, and a profile too, each with its page of cards', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })
    expect((await w.get('/@maker')).text).toContain('class="vgrid"')
    const person = await w.person('ada@example.org', 'ada', 'Ada')
    const following = await w.get('/following', { cookie: person.cookie })
    expect(following.text).toContain('<aside class="rail" id="menu">')
    expect(following.text).toContain('<a href="/following" aria-current="page">')
  })

  test('no page loads anything from another origin: no fonts, images or stylesheets, and the only script is our own /app.js', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    for (const path of ['/', `/p/${id}`, `/p/${id}/full`, '/@maker', '/login']) {
      const res = await w.get(path)
      expect(res.text).not.toMatch(/<(img|link rel="stylesheet")/i)
      // The one script is our own static file; nothing is inline and nothing comes from another host.
      expect([...res.text.matchAll(/<script[^>]*>/gi)].map((m) => m[0])).toEqual(path === `/p/${id}/full` ? [] : ['<script src="/app.js" defer>'])
      expect(res.text).not.toMatch(/@import|url\(/)
      expect(res.text).not.toContain(String.fromCharCode(0x2014))
    }
  })
})
