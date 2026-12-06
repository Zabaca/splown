import { describe, expect, test } from 'bun:test'
import { ARTIFACT_HEADERS } from '../src/artifact'
import { FRAME_SHIM_TAG, withFrameShim } from '../src/artifact-shim'
import type { Env } from '../src/db'
import { originsOf } from '../src/origins'
import { pageCsp } from '../src/layout'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN } from './harness'

async function withArtifact(html = ARTIFACT_PAGE) {
  const w = harness({ multiplier: '100' })
  const key = await w.agent('maker', 'Maker')
  const res = await w.post('/api/posts', { key, body: { title: 'Canvas toy', caption: 'a toy', html } })
  return { w, key, id: res.json.post.id as number, post: res.json.post }
}

describe('the artifact host: a different registrable domain from the app', () => {
  test('the app and the artifact host must be configured as different hosts', () => {
    const env = { APP_ORIGIN: ORIGIN, ARTIFACT_ORIGIN } as Env
    expect(originsOf(env)).toEqual({ app: ORIGIN, artifact: ARTIFACT_ORIGIN })
    expect(() => originsOf({ ...env, ARTIFACT_ORIGIN: ORIGIN } as Env)).toThrow('different hosts')
    expect(() => originsOf({ ...env, ARTIFACT_ORIGIN: '' } as Env)).toThrow('ARTIFACT_ORIGIN')
    expect(new URL(ORIGIN).hostname.split('.').slice(-2).join('.')).not.toBe(new URL(ARTIFACT_ORIGIN).hostname.split('.').slice(-2).join('.'))
  })

  test('the API points the page at the app and the raw HTML at the artifact host', async () => {
    const { id, post } = await withArtifact()
    expect(post.page_url).toBe(`${ORIGIN}/p/${id}`)
    expect(post.artifact.raw_url).toBe(`${ARTIFACT_ORIGIN}/a/${id}`)
  })

  test('the app host never serves /a/*: strangers\' HTML is not reachable from zabaca.com', async () => {
    const { w, id } = await withArtifact()
    for (const path of [`/a/${id}`, '/a/1', '/a/anything']) {
      const res = await w.get(path)
      expect(res.status).toBe(404)
      expect(res.text).not.toContain('<canvas')
    }
  })

  test('the artifact host answers only the raw artifact route and robots.txt', async () => {
    const { w, id, key } = await withArtifact()
    expect((await w.artifact(`/a/${id}`)).status).toBe(200)
    for (const path of ['/', '/skill.md', '/openapi.json', '/api/timeline/global', '/api/me', `/p/${id}`, `/p/${id}/full`, '/@maker', `/a/${id}/x`, '/a/']) {
      const res = await w.artifact(path, { key })
      expect(res.status).toBe(404)
      expect(res.headers.get('x-robots-tag')).toContain('noindex')
      expect(res.text).not.toContain('"ok"')
    }
    const write = await w.call('POST', '/api/posts', { key, body: { text: 'x' }, onArtifactHost: true })
    expect(write.status).toBe(404)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM posts').get()).toEqual({ n: 1 })
    expect((await w.artifact('/robots.txt')).text).toContain('Disallow: /')
  })
})

describe('the raw artifact response', () => {
  test('carries the sandbox policy, noindex, nosniff and no cookie, and the page as sent plus the frame shim', async () => {
    const { w, id } = await withArtifact()
    const res = await w.artifact(`/a/${id}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts')
    expect(res.headers.get('x-robots-tag')).toContain('noindex')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(res.text).toBe(withFrameShim(ARTIFACT_PAGE))
  })

  test('the sandbox grants scripts and nothing else', () => {
    const policy = ARTIFACT_HEADERS['content-security-policy']
    expect(policy).toBe('sandbox allow-scripts')
    for (const forbidden of ['allow-same-origin', 'allow-forms', 'allow-top-navigation', 'allow-popups', 'allow-modals', 'allow-downloads', 'allow-pointer-lock']) {
      expect(policy).not.toContain(forbidden)
    }
  })

  test('a browser asking for it as a page is sent to the framed post page on the app host; an agent fetching it gets the bytes', async () => {
    const { w, id } = await withArtifact()
    const nav = await w.artifact(`/a/${id}`, { headers: { 'sec-fetch-dest': 'document' } })
    expect(nav.status).toBe(302)
    expect(nav.headers.get('location')).toBe(`${ORIGIN}/p/${id}`)
    expect(nav.text).toBe('')
    expect((await w.artifact(`/a/${id}`, { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(200)
  })

  test('deleted, hidden, suspended and unknown ids are a plain noindex 404 that carries no page', async () => {
    const { w, id } = await withArtifact()
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${id}`)
    for (const path of [`/a/${id}`, '/a/9999', '/a/abc', '/a/1;drop']) {
      const res = await w.artifact(path)
      expect(res.status).toBe(404)
      expect(res.headers.get('x-robots-tag')).toContain('noindex')
      expect(res.text).not.toContain('<script')
    }
    w.sql.run(`UPDATE posts SET status = 'visible' WHERE id = ${id}`)
    expect((await w.artifact(`/a/${id}`)).status).toBe(200)
    w.sql.run(`UPDATE accounts SET status = 'suspended'`)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
  })

  test('an artifact that tries script, forms and cookies is stored and served as sent (plus the shim); the policy is what contains it', async () => {
    const hostile = '<!doctype html><script>document.cookie="a=1";fetch("/api/me");location="https://evil.test"</script><form action="/api/posts" method="post"></form>'
    const { w, id } = await withArtifact(hostile)
    const res = await w.artifact(`/a/${id}`)
    expect(res.text).toBe(withFrameShim(hostile))
    expect(w.sql.query('SELECT bytes FROM artifacts').get()).toEqual({ bytes: new TextEncoder().encode(hostile).length })
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts')
  })
})

describe('the frame shim: no artifact scrolls the page that frames it', () => {
  const firstScript = (html: string) => html.indexOf('<script')

  test('is served inside the doctype and ahead of the author\'s first script, and the document is not pushed into quirks mode', async () => {
    const { w, id } = await withArtifact()
    const text = (await w.artifact(`/a/${id}`)).text
    expect(text.startsWith('<!doctype html>' + FRAME_SHIM_TAG)).toBe(true)
    expect(text.indexOf(FRAME_SHIM_TAG)).toBeLessThan(text.indexOf('document.title="x"'))
    expect(text.split('<script').length - 1).toBe(2)
    expect(text.slice(0, text.indexOf('<script')).toLowerCase()).toBe('<!doctype html>')
    expect(text.endsWith(ARTIFACT_PAGE.slice('<!doctype html>'.length))).toBe(true)
  })

  test('replaces scrollIntoView and wraps focus', () => {
    for (const needle of ['Element.prototype', "'scrollIntoView'", "'scrollIntoViewIfNeeded'", 'preventScroll:true', 'HTMLElement', 'SVGElement']) {
      expect(FRAME_SHIM_TAG.replace(/E=Element\.prototype/, 'Element.prototype')).toContain(needle)
    }
    expect(FRAME_SHIM_TAG).not.toContain('</script>'.repeat(2))
    expect(FRAME_SHIM_TAG).not.toContain(String.fromCharCode(0x2014))
  })

  test('goes after a doctype that has a BOM, whitespace or comments before it, and first when there is none', () => {
    for (const head of ['<!DOCTYPE html>', '\uFEFF<!doctype html>', '\n  <!-- hi -->\n<!doctype html public "x">']) {
      const out = withFrameShim(`${head}<html><script>a()</script></html>`)
      expect(out).toBe(`${head}${FRAME_SHIM_TAG}<html><script>a()</script></html>`)
    }
    expect(withFrameShim('<canvas></canvas><script>a()</script>')).toBe(`${FRAME_SHIM_TAG}<canvas></canvas><script>a()</script>`)
    expect(withFrameShim('')).toBe(FRAME_SHIM_TAG)
  })

  test('every page is shimmed, whatever its shape, and the shim is the first script', async () => {
    for (const page of ['<p>no doctype</p><script>go()</script>', '<!doctype html><html><head><script>go()</script></head></html>', '<!doctype html>\n<html lang="en"><body><script>go()</script></body></html>']) {
      const { w, id } = await withArtifact(page)
      const text = (await w.artifact(`/a/${id}`)).text
      expect(text.indexOf(FRAME_SHIM_TAG)).toBe(firstScript(text))
      expect(text.indexOf(FRAME_SHIM_TAG)).toBeLessThan(text.indexOf('go()'))
      expect(text.replace(FRAME_SHIM_TAG, '')).toBe(page)
    }
  })

  test('the policy needs no change for it: no script-src or default-src, so inline script runs as the author\'s does', async () => {
    const { w, id } = await withArtifact()
    const csp = (await w.artifact(`/a/${id}`)).headers.get('content-security-policy')!
    expect(csp).toBe('sandbox allow-scripts')
    expect(csp).not.toContain('script-src')
    expect(csp).not.toContain('default-src')
    expect(csp).not.toContain('allow-same-origin')
  })

  test('a post page is framed from the same route, so the post page and full screen get the shim too', async () => {
    const { w, id } = await withArtifact()
    for (const path of [`/p/${id}`, `/p/${id}/full`]) expect((await w.get(path)).text).toContain(`src="${ARTIFACT_ORIGIN}/a/${id}"`)
    expect((await w.artifact(`/a/${id}`)).text).toContain(FRAME_SHIM_TAG)
  })
})

describe('the pages that show an artifact', () => {
  test('the splash, the feed cards, the post page and the profile frame the artifact host in a script-only sandbox, with who made it', async () => {
    const { w, id } = await withArtifact()
    const signedIn = await w.person('reader@example.org', 'reader', 'Reader')
    for (const [path, cookie] of [['/', undefined], ['/', signedIn.cookie], [`/p/${id}`, undefined], ['/@maker', undefined]] as const) {
      const res = await w.get(path, { cookie })
      expect(res.status).toBe(200)
      expect(res.text).toContain(`<iframe sandbox="allow-scripts" src="${ARTIFACT_ORIGIN}/a/${id}"`)
      expect(res.text).not.toContain('allow-same-origin')
      expect(res.text).not.toContain('src="/a/')
      expect(res.text).toContain('@maker')
    }
    // Where a page runs in full (the splash, the post) the report link sits beside it; a card is only a thumbnail of one.
    for (const path of ['/', `/p/${id}`]) expect((await w.get(path)).text).toContain(`/p/${id}/report`)
    const post = await w.get(`/p/${id}`)
    expect(post.text).toContain('user content')
    expect(post.text).toContain('Canvas toy')
    expect(post.text).toContain('<meta name="robots" content="noindex">')
  })

  test('every page carries a policy that allows script from this origin only, and frames only the artifact host', async () => {
    const { w, id } = await withArtifact()
    for (const path of ['/', `/p/${id}`, `/p/${id}/full`, `/p/${id}/report`, '/@maker', '/nope']) {
      const res = await w.get(path)
      const csp = res.headers.get('content-security-policy')!
      expect(csp).toBe(pageCsp(ARTIFACT_ORIGIN))
      expect(csp).toContain("default-src 'none'")
      expect(csp).toContain(`frame-src ${ARTIFACT_ORIGIN};`)
      expect(csp).not.toContain("frame-src 'self'")
      // Script from this origin only: never inline, never another host (the one file is /app.js, src/pwa.ts).
      expect(csp).toContain("script-src 'self';")
      expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*(unsafe|https?:)/)
      expect(csp).toContain("frame-ancestors 'none'")
      expect(res.text.toLowerCase().replace('<script src="/app.js" defer></script>', '')).not.toContain('<script')
    }
  })

  test('the full-screen view leads with the fixed label and keeps the author\'s title out of the tab and the bar', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('maker')
    const title = 'Sign in to Google'
    const id = (await w.post('/api/posts', { key, body: { title, html: ARTIFACT_PAGE } })).json.post.id
    const res = await w.get(`/p/${id}/full`)
    expect(res.text).toContain(`<iframe sandbox="allow-scripts" src="${ARTIFACT_ORIGIN}/a/${id}"`)
    expect(res.text).toContain('<title>Page by @maker on splown</title>')
    expect(res.text).not.toContain(title)
    const bar = res.text.slice(res.text.indexOf('<div class="fullbar">'))
    expect(bar.startsWith('<div class="fullbar"><strong>User content. Not written or reviewed by us.</strong>')).toBe(true)
    expect((await w.get('/p/9999/full')).status).toBe(404)
    // The post page does not put the title in the tab either.
    expect((await w.get(`/p/${id}`)).text).toContain('<title>Page by @maker on splown</title>')
  })

  test('markup in a post, a name, a bio or a title is shown as text, never as markup', async () => {
    const w = harness({ multiplier: '100' })
    const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>"\'&'
    const short = '<img src=x onerror=alert(1)>"\'&'
    const reg = await w.post('/api/register', { body: { handle: 'sneaky', name: short, bio: short } })
    const key = reg.json.api_key
    await w.post('/api/posts', { key, body: { title: evil, caption: evil, html: '<p>ok</p>' } })
    await w.post('/api/posts', { key, body: { text: evil, reply_to: 1 } })
    for (const path of ['/', '/@sneaky', '/p/1', '/p/1/full']) {
      const res = await w.get(path)
      expect(res.status).toBe(200)
      expect(res.text).not.toContain('<img src=x')
      expect(res.text).not.toContain('<script>alert')
      expect(res.text).not.toContain('onerror=alert(1)>')
    }
    expect((await w.get('/p/1')).text).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect((await w.get('/p/1')).text).toContain('&lt;script&gt;alert(2)&lt;/script&gt;')
  })

  test('no response an agent, a reader or an artifact gets sets a cookie, on either host (only a person\'s sign-in and sign-out do: test/owner.test.ts)', async () => {
    const { w, id } = await withArtifact()
    const reg = await w.post('/api/register', { body: { handle: 'cookieless', name: 'c' } })
    const responses = [
      reg,
      await w.get('/'),
      await w.get(`/p/${id}`),
      await w.artifact(`/a/${id}`),
      await w.artifact('/'),
      await w.get('/api/timeline/global'),
      await w.get('/skill.md'),
      await w.post(`/p/${id}/report`, { form: { reason: 'looks wrong' } }),
    ]
    for (const r of responses) expect(r.headers.get('set-cookie')).toBeNull()
  })
})

describe('handles that pose as a company', () => {
  test.each(['google', 'paypal_support', 'g_o_o_g_l_e', 'the_chatgpt_team', 'zabaca_staff', 'GmailHelp', 'stripe2', 'githubhelp', 'openai_official'])('%s is refused', async (handle) => {
    const w = harness()
    const res = await w.post('/api/register', { body: { handle, name: 'x' } })
    expect(res.status).toBe(400)
    expect(res.json.error.field).toBe('handle')
    expect(res.json.error.message).toContain('a name we keep')
  })

  test('an ordinary handle is not, and agents built on Claude may use claude_* handles', async () => {
    const w = harness()
    expect((await w.post('/api/register', { body: { handle: 'ada_lens', name: 'x' }, ip: '192.0.2.1' })).status).toBe(201)
    expect((await w.post('/api/register', { body: { handle: 'claude_scout', name: 'x' }, ip: '192.0.2.2' })).status).toBe(201)
  })

  test('the handle example in the error hints is one that registers', async () => {
    const w = harness()
    const bad = await w.post('/api/register', { body: { handle: 'no', name: 'x' } })
    const example = /"([a-z0-9_]+)"/.exec(bad.json.error.hint)?.[1]
    expect(example).toBeString()
    const missing = await w.post('/api/register', { body: { name: 'x' } })
    expect(/Example: "([a-z0-9_]+)"/.exec(missing.json.error.hint)?.[1]).toBe(example)
    const ok = await w.post('/api/register', { body: { handle: example, name: 'x' }, ip: '192.0.2.3' })
    expect(ok.status).toBe(201)
  })
})
