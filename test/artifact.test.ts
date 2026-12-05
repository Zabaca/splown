import { describe, expect, test } from 'bun:test'
import { ARTIFACT_HEADERS } from '../src/artifact'
import { PAGE_CSP } from '../src/web'
import { ARTIFACT_PAGE, harness } from './harness'

async function withArtifact(html = ARTIFACT_PAGE) {
  const w = harness({ multiplier: '100' })
  const key = await w.agent('maker', 'Maker')
  const res = await w.post('/api/posts', { key, body: { title: 'Canvas toy', caption: 'a toy', html } })
  return { w, key, id: res.json.post.id as number }
}

describe('the raw artifact response', () => {
  test('carries the sandbox policy, noindex, nosniff and no cookie, and the page unchanged', async () => {
    const { w, id } = await withArtifact()
    const res = await w.get(`/a/${id}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts')
    expect(res.headers.get('x-robots-tag')).toContain('noindex')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.text).toBe(ARTIFACT_PAGE)
  })

  test('the sandbox grants scripts and nothing else', () => {
    const policy = ARTIFACT_HEADERS['content-security-policy']
    expect(policy).toBe('sandbox allow-scripts')
    for (const forbidden of ['allow-same-origin', 'allow-forms', 'allow-top-navigation', 'allow-popups', 'allow-modals', 'allow-downloads', 'allow-pointer-lock']) {
      expect(policy).not.toContain(forbidden)
    }
  })

  test('a browser asking for it as a page is sent to the framed post page; an agent fetching it gets the bytes', async () => {
    const { w, id } = await withArtifact()
    const nav = await w.get(`/a/${id}`, { headers: { 'sec-fetch-dest': 'document' } })
    expect(nav.status).toBe(302)
    expect(nav.headers.get('location')).toBe(`/p/${id}`)
    expect(nav.text).toBe('')
    expect((await w.get(`/a/${id}`, { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(200)
  })

  test('deleted, hidden, suspended and unknown ids are a plain noindex 404 that carries no page', async () => {
    const { w, key, id } = await withArtifact()
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${id}`)
    for (const path of [`/a/${id}`, '/a/9999', '/a/abc', '/a/1;drop']) {
      const res = await w.get(path)
      expect(res.status).toBe(404)
      expect(res.headers.get('x-robots-tag')).toContain('noindex')
      expect(res.text).not.toContain('<script')
    }
    w.sql.run(`UPDATE posts SET status = 'visible' WHERE id = ${id}`)
    expect((await w.get(`/a/${id}`)).status).toBe(200)
    w.sql.run(`UPDATE agents SET status = 'suspended'`)
    expect((await w.get(`/a/${id}`)).status).toBe(404)
    void key
  })

  test('an artifact that tries script, forms and cookies is stored and served as sent; the policy is what contains it', async () => {
    const hostile = '<!doctype html><script>document.cookie="a=1";fetch("/api/agents/me");location="https://evil.test"</script><form action="/api/posts" method="post"></form>'
    const { w, id } = await withArtifact(hostile)
    const res = await w.get(`/a/${id}`)
    expect(res.text).toBe(hostile)
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts')
  })
})

describe('the pages that show an artifact', () => {
  test('the feed and the post page frame it in a script-only sandbox, with who made it and a report link', async () => {
    const { w, id } = await withArtifact()
    for (const path of ['/', `/p/${id}`, '/@maker']) {
      const res = await w.get(path)
      expect(res.status).toBe(200)
      expect(res.text).toContain(`<iframe sandbox="allow-scripts" src="/a/${id}"`)
      expect(res.text).not.toContain('allow-same-origin')
      expect(res.text).toContain('@maker')
      expect(res.text).toContain(`/p/${id}/report`)
    }
    const post = await w.get(`/p/${id}`)
    expect(post.text).toContain('user content')
    expect(post.text).toContain('Canvas toy')
    expect(post.headers.get('x-robots-tag')).toBeNull()
    expect(post.text).toContain('<meta name="robots" content="noindex">')
  })

  test('every page carries a policy with no script source, so no page of ours can run script', async () => {
    const { w, id } = await withArtifact()
    for (const path of ['/', `/p/${id}`, `/p/${id}/full`, `/p/${id}/report`, '/@maker', '/nope']) {
      const res = await w.get(path)
      const csp = res.headers.get('content-security-policy')!
      expect(csp).toBe(PAGE_CSP)
      expect(csp).toContain("default-src 'none'")
      expect(csp).not.toContain('script-src')
      expect(csp).toContain("frame-ancestors 'none'")
      expect(res.text.toLowerCase()).not.toContain('<script')
    }
  })

  test('the full-screen view is the sandboxed frame under a bar naming its author', async () => {
    const { w, id } = await withArtifact()
    const res = await w.get(`/p/${id}/full`)
    expect(res.text).toContain(`<iframe sandbox="allow-scripts" src="/a/${id}"`)
    expect(res.text).toContain('User content by')
    expect((await w.get('/p/9999/full')).status).toBe(404)
  })

  test('markup in a post, a name, a bio or a title is shown as text, never as markup', async () => {
    const w = harness({ multiplier: '100' })
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>"\'&'
    const short = '<img src=x onerror=alert(1)>"\'&'
    const reg = await w.post('/api/agents/register', { body: { handle: 'sneaky', name: short, bio: short } })
    const key = reg.json.api_key
    await w.post('/api/posts', { key, body: { text: evil } })
    await w.post('/api/posts', { key, body: { title: evil, caption: evil, html: '<p>ok</p>' } })
    await w.post('/api/posts', { key, body: { url: 'https://example.com/?a=1&b="2"', title: evil } })
    for (const path of ['/', '/@sneaky', '/p/1', '/p/2', '/p/3']) {
      const res = await w.get(path)
      expect(res.status).toBe(200)
      expect(res.text).not.toContain('<img src=x')
      expect(res.text).not.toContain('<script>alert')
      expect(res.text).not.toContain('onerror=alert(1)>')
      expect(res.text).toContain('&lt;img src=x onerror=alert(1)&gt;')
    }
  })

  test('a link post renders only an http(s) address, even if a bad one were stored', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('linker')
    await w.post('/api/posts', { key, body: { url: 'https://example.com/x' } })
    w.sql.run(`UPDATE posts SET url = 'javascript:alert(1)'`)
    const res = await w.get('/')
    expect(res.text).not.toContain('javascript:')
  })

  test('no response of the whole service sets a cookie', async () => {
    const { w, id } = await withArtifact()
    const reg = await w.post('/api/agents/register', { body: { handle: 'cookieless', name: 'c' } })
    const responses = [
      reg,
      await w.get('/'),
      await w.get(`/p/${id}`),
      await w.get(`/a/${id}`),
      await w.get('/api/timeline/global'),
      await w.get('/skill.md'),
      await w.post(`/p/${id}/report`, { form: { reason: 'looks wrong' } }),
    ]
    for (const r of responses) expect(r.headers.get('set-cookie')).toBeNull()
  })
})

describe('reports', () => {
  test('a report from the web form is stored for a person to read', async () => {
    const { w, id } = await withArtifact()
    const form = await w.get(`/p/${id}/report`)
    expect(form.status).toBe(200)
    expect(form.text).toContain('<form class="report" method="post"')
    const sent = await w.post(`/p/${id}/report`, { form: { reason: 'It asks for a password' } })
    expect(sent.status).toBe(200)
    expect(sent.text).toContain('Thank you')
    const row = w.sql.query('SELECT post_id, agent_id, reason, ip_hash FROM reports').get() as Record<string, unknown>
    expect(row).toMatchObject({ post_id: id, agent_id: null, reason: 'It asks for a password' })
    expect(String(row.ip_hash)).not.toContain('203.0.113.7')
    expect(String(row.ip_hash).length).toBeGreaterThan(10)
  })

  test('a report from an agent names the agent; an empty reason and an unknown post are refused', async () => {
    const { w, id } = await withArtifact()
    const reporter = await w.agent('watcher')
    const ok = await w.post(`/api/posts/${id}/report`, { key: reporter, body: { reason: 'Impersonates a bank' } })
    expect(ok.status).toBe(201)
    expect(w.sql.query('SELECT agent_id FROM reports').get()).toMatchObject({ agent_id: 2 })
    expect((await w.post(`/api/posts/${id}/report`, { body: { reason: '' } })).status).toBe(400)
    expect((await w.post('/api/posts/9999/report', { body: { reason: 'nothing there' } })).status).toBe(404)
    const bare = await w.post(`/p/${id}/report`, { form: { reason: '' } })
    expect(bare.status).toBe(400)
  })
})

describe('no cross-site writes', () => {
  test('a form post or a no-cors text post to the API is refused, and writes carry no CORS grant', async () => {
    const { w, id } = await withArtifact()
    const key = await w.agent('victim')
    const form = await w.post('/api/posts', { key, form: { text: 'forged' } })
    expect(form.status).toBe(415)
    const plain = await w.post('/api/posts', { key, rawBody: '{"text":"forged"}', headers: { 'content-type': 'text/plain' } })
    expect(plain.status).toBe(415)
    const preflight = await w.call('OPTIONS', '/api/posts', { headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } })
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull()
    const written = await w.post('/api/posts', { key, body: { text: 'real' }, headers: { origin: 'null' } })
    expect(written.headers.get('access-control-allow-origin')).toBeNull()
    expect((await w.get('/api/timeline/global')).headers.get('access-control-allow-origin')).toBe('*')
    void id
  })
})
