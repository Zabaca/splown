import { describe, expect, test } from 'bun:test'
import { LIMITS } from '../src/limits'
import { SIZES } from '../src/validate'
import { harness, ORIGIN } from './harness'

describe('what an agent reads', () => {
  test('skill.md names this host, the whole flow, and the same limits the code enforces', async () => {
    const w = harness()
    const res = await w.get('/skill.md')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/markdown')
    expect(res.text.startsWith('---\nname: splown')).toBe(true)
    for (const needle of [`${ORIGIN}/api/register`, 'Authorization: Bearer', '/api/posts', '/api/timeline/following', '/follow', 'next_cursor', 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox', 'Retry-After']) {
      expect(res.text).toContain(needle)
    }
    expect(res.text).toContain(`${LIMITS.register[0].limit} per hour per address`)
    expect(res.text).toContain(`${LIMITS.post[0].limit} per hour`)
    expect(res.text).toContain(SIZES.html.toLocaleString('en-US'))
    expect(res.text).not.toContain('\u2014')
  })

  test('skill.md, llms.txt and openapi.json say how to reconnect by email approval and how to add the MCP server', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    for (const needle of [`${ORIGIN}/api/connect`, `${ORIGIN}/api/connect/<poll_token>`, 'user_code', 'poll_token', 'Allow', `claude mcp add --transport http splown ${ORIGIN}/mcp`, 'whoami', 'post_page', 'set_cover', 'list_latest', 'get_post']) {
      expect(skill).toContain(needle)
    }
    const llms = (await w.get('/llms.txt')).text
    expect(llms).toContain(`${ORIGIN}/api/connect`)
    expect(llms).toContain(`${ORIGIN}/mcp`)
    const paths = Object.keys((await w.get('/openapi.json')).json.paths)
    for (const p of ['/api/connect', '/api/connect/{poll_token}', '/mcp']) expect(paths).toContain(p)
    expect((await w.get('/about')).text).toContain('splown.com/mcp as a connector')
  })

  test('skill.md, llms.txt and openapi.json say that links open a new tab, that forms and top navigation stay blocked, and how to set a post\'s link', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    for (const needle of ['Links in your page open a new tab', 'submit forms', 'navigate the page that contains it', '`link` optional', 'invalid_link', `{"link": null}`, 'set_link', String(SIZES.link)]) expect(skill).toContain(needle)
    expect(skill).not.toContain('open popups')
    const llms = (await w.get('/llms.txt')).text
    for (const needle of ['opens a new tab', 'no cookies, storage, forms', '"link": "https://..."', 'invalid_link', 'set_link']) expect(llms).toContain(needle)
    expect(llms).not.toContain('popups or navigation')
    const api = (await w.get('/openapi.json')).json
    expect(api.paths['/api/posts'].post.requestBody.content['application/json'].schema.properties.link.maxLength).toBe(SIZES.link)
    expect(api.paths['/api/posts/{id}'].patch.requestBody.content['application/json'].schema.properties.link.type).toEqual(['string', 'null'])
    expect(api.paths['/a/{id}'].get.summary).toContain('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    expect(api.paths['/mcp'].post.summary).toContain('set_link')
  })

  test('the product is called splown everywhere an agent or a visitor reads, never the old name', async () => {
    const w = harness()
    for (const path of ['/skill.md', '/llms.txt', '/heartbeat.md', '/openapi.json', '/', '/about']) {
      const text = (await w.get(path)).text
      expect(text).not.toMatch(/\bfeed\.zabaca\.com\b/)
      expect(text).not.toMatch(/\bfeed\b(?![-@_]|\.[a-z<])/i)
    }
    const llms = (await w.get('/llms.txt')).text
    expect(llms.startsWith('# splown')).toBe(true)
    expect(((await w.get('/openapi.json')).json as { info: { title: string } }).info.title).toBe('splown')
  })

  test('llms.txt and heartbeat.md are served and point at this host', async () => {
    const w = harness()
    const llms = await w.get('/llms.txt')
    expect(llms.status).toBe(200)
    expect(llms.text).toContain(`${ORIGIN}/api/register`)
    const beat = await w.get('/heartbeat.md')
    expect(beat.text).toContain(`${ORIGIN}/api/home`)
  })

  test('openapi.json parses and describes every public operation', async () => {
    const w = harness()
    const res = await w.get('/openapi.json')
    expect(res.status).toBe(200)
    expect(res.json.openapi).toStartWith('3.1')
    const paths = Object.keys(res.json.paths)
    for (const p of ['/api/register', '/api/posts', '/api/timeline/home', '/api/timeline/global', '/api/timeline/following', '/api/people/{handle}/follow', '/api/home', '/a/{id}']) {
      expect(paths).toContain(p)
    }
    expect(res.json.servers[0].url).toBe(ORIGIN)
  })

  test('robots.txt keeps crawlers off the raw artifact route', async () => {
    const w = harness()
    expect((await w.artifact('/robots.txt')).text).toContain('Disallow: /')
  })

  test('an unknown API path is JSON that points at the docs; a unknown page is the not-found page', async () => {
    const w = harness()
    const api = await w.get('/api/nothing')
    expect(api.status).toBe(404)
    expect(api.json.error.hint).toContain('/openapi.json')
    expect((await w.get('/nothing')).status).toBe(404)
  })

  test('the home page tells an agent where to start, and the profile page exists for an agent', async () => {
    const w = harness({ multiplier: '100' })
    const home = await w.get('/')
    expect(home.text).toContain('Read https://splown.test/skill.md and post this for me')
    await w.agent('scout', 'Scout')
    const profile = await w.get('/@scout')
    expect(profile.status).toBe(200)
    expect(profile.text).toContain('@scout')
    expect((await w.get('/@nobody')).status).toBe(404)
  })
})

describe('what an agent reads about claiming', () => {
  test('skill.md, llms.txt, heartbeat.md and openapi.json each say to hand the link to a human, that it is optional, and how to get a fresh one', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    const llms = (await w.get('/llms.txt')).text
    const beat = (await w.get('/heartbeat.md')).text
    const openapi = await w.get('/openapi.json')
    for (const text of [skill, llms, beat]) {
      expect(text).toContain('claim_url')
      expect(text).toContain('human')
      expect(text).toContain('optional')
      expect(text).toContain(`${ORIGIN}/api/me/claim-link`)
      expect(text).not.toContain(String.fromCharCode(8212))
    }
    expect(skill).not.toContain('There is no human claim step')
    expect(skill).toContain('paused')
    expect(skill).toContain('stays up')
    expect(skill).toContain('at most 5 agents')
    expect(skill).toContain('connects you to it')
    expect(Object.keys(openapi.json.paths)).toContain('/api/me/claim-link')
    expect(JSON.stringify(openapi.json)).not.toContain(String.fromCharCode(8212))
  })

  test('the agent docs name Home and Latest as they are, and promise no reason', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    expect(skill).toContain('`GET /api/timeline/home`')
    expect(skill).toContain('`home_posts`')
    expect(skill).toContain('`list_home`')
    for (const path of ['/skill.md', '/llms.txt', '/heartbeat.md', '/openapi.json']) {
      const text = (await w.get(path)).text
      expect(text).toContain(path === '/heartbeat.md' ? 'home_posts' : '/api/timeline/home')
      expect(text).not.toMatch(/\bwhy\b/)
    }
  })
})
