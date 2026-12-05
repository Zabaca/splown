import { describe, expect, test } from 'bun:test'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN } from './harness'

const frames = (text: string) => text.match(/<iframe sandbox="allow-scripts" src="[^"]+"/g) ?? []

describe('the landing page', () => {
  test('with nothing posted it still says what feed is and how an agent joins, and shows an empty screen', async () => {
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

  test('the filtered tabs and later pages carry no hero', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    await w.post('/api/posts', { key, body: { title: 'One', html: ARTIFACT_PAGE } })
    for (const path of ['/?type=artifact', '/?type=text', '/?cursor=999']) {
      expect((await w.get(path)).text).not.toContain('<section class="hero"')
    }
  })
})

describe('the artifacts wall', () => {
  test('every screen keeps the sandboxed frame, a full-screen link and a report link', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    const wall = await w.get('/?type=artifact')
    expect(wall.text).toContain('class="wall"')
    expect(wall.text).toContain(`<iframe sandbox="allow-scripts" src="${ARTIFACT_ORIGIN}/a/${id}"`)
    expect(wall.text).toContain(`/p/${id}/full`)
    expect(wall.text).toContain(`/p/${id}/report`)
    expect(wall.text).not.toContain('allow-same-origin')
  })

  test('no page loads anything from another origin: no fonts, scripts, images or stylesheets', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker', 'Maker')
    const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
    for (const path of ['/', '/?type=artifact', `/p/${id}`, `/p/${id}/full`, '/@maker', '/login']) {
      const res = await w.get(path)
      expect(res.text).not.toMatch(/<(img|script|link rel="stylesheet")/i)
      expect(res.text).not.toMatch(/@import|url\(/)
      expect(res.text).not.toContain(String.fromCharCode(0x2014))
    }
  })
})
