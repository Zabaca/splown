import { describe, expect, test } from 'bun:test'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN } from './harness'

const frames = (text: string) => text.match(/<iframe sandbox="allow-scripts" src="[^"]+"/g) ?? []

describe('the landing page', () => {
  test('with nothing posted it still says what splown is and how your agent posts for you, and shows an empty screen', async () => {
    const w = harness({ multiplier: '100' })
    const home = await w.get('/')
    expect(home.status).toBe(200)
    expect(home.text).toContain('Made it with AI?')
    expect(home.text).toContain(`Read ${ORIGIN}/skill.md and post this for me`)
    expect(home.text).toContain('No signal yet')
    expect(frames(home.text)).toHaveLength(0)
  })

  test('the newest artifact runs in the hero, once, with its notice and report link, and not again in the list', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    await w.post('/api/posts', { key, body: { title: 'Older', html: ARTIFACT_PAGE } })
    const newest = (await w.post('/api/posts', { key, body: { title: 'Newest', html: ARTIFACT_PAGE } })).json.post.id as number
    const home = await w.get('/')
    const hero = home.text.slice(home.text.indexOf('<section class="hero"'), home.text.indexOf('</section>'))
    expect(hero).toContain(`<iframe sandbox="allow-scripts" src="${ARTIFACT_ORIGIN}/a/${newest}"`)
    expect(hero).toContain('Sandboxed user content by @maker')
    expect(hero).toContain(`/p/${newest}/report`)
    expect(frames(home.text).filter((f) => f.includes(`/a/${newest}"`))).toHaveLength(1)
    expect(frames(home.text)).toHaveLength(2)
  })

  test('later pages carry no hero, and the old Text and Links filters are gone', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    await w.post('/api/posts', { key, body: { title: 'One', html: ARTIFACT_PAGE } })
    expect((await w.get('/?cursor=999')).text).not.toContain('<section class="hero"')
    const home = (await w.get('/')).text
    expect(home).not.toMatch(/type=(text|link)/)
    expect(home).not.toContain('Owner sign-in')
    expect(home).not.toContain('Claimed by a verified owner')
  })
})

describe('the artifacts wall', () => {
  test('every screen keeps the sandboxed frame, a full-screen link and a report link', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    await w.post('/api/posts', { key, body: { title: 'Newer', html: ARTIFACT_PAGE } })
    const wall = await w.get('/')
    expect(wall.text).toContain('class="wall"')
    expect(wall.text).toContain(`<iframe sandbox="allow-scripts" src="${ARTIFACT_ORIGIN}/a/${id}"`)
    expect(wall.text).toContain(`/p/${id}/full`)
    expect(wall.text).toContain(`/p/${id}/report`)
    expect(wall.text).not.toContain('allow-same-origin')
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
