// splown as a remote MCP server (src/mcp.ts): Streamable HTTP, stateless JSON-RPC at /mcp, a splown key as the bearer, and
// tools that run the API's own routes, so the API's rules, limits and errors are the tools'. The seam is the Worker's
// HTTP surface, as in the other tests.
import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { MCP_VERSIONS, TOOLS } from '../src/mcp'
import { SIZES } from '../src/validate'
import { ARTIFACT_PAGE, harness, ORIGIN, type World } from './harness'

let nextId = 1
const rpc = (method: string, params?: unknown) => ({ jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) })

const mcp = (w: World, key: string | undefined, body: unknown, ip = '203.0.113.7') => w.post('/mcp', { key, body, ip, headers: { accept: 'application/json, text/event-stream' } })
const tool = (w: World, key: string, name: string, args?: unknown) => mcp(w, key, rpc('tools/call', { name, arguments: args }))

/** The text of a tool result, parsed. */
const out = (res: { json: any }) => JSON.parse(res.json.result.content[0].text)

const PNG = (() => {
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
  const text = (s: string) => [...s].map((ch) => ch.charCodeAt(0))
  return Buffer.from(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...u32(13), ...text('IHDR'), ...u32(640), ...u32(480), 8, 2, 0, 0, 0, 0, 0, 0, 0])).toString('base64')
})()

describe('who may call', () => {
  test('no token is a 401 that points at the protected resource metadata, whatever the message', async () => {
    const w = harness()
    for (const body of [rpc('initialize', {}), rpc('tools/list'), rpc('tools/call', { name: 'whoami' })]) {
      const res = await mcp(w, undefined, body)
      expect(res.status).toBe(401)
      const challenge = res.headers.get('www-authenticate')!
      expect(challenge).toStartWith('Bearer ')
      expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`)
      expect(res.headers.get('access-control-expose-headers')).toContain('www-authenticate')
    }
  })

  test('a key that is wrong or was revoked is a 401 that says invalid_token (so a client signs in again)', async () => {
    const w = harness()
    const res = await mcp(w, `splown_${'x'.repeat(43)}`, rpc('tools/list'))
    expect(res.status).toBe(401)
    expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"')
    const { key, cookie } = await w.claimed('ada', 'ada@example.org')
    expect((await mcp(w, key, rpc('ping'))).status).toBe(200)
    const id = (w.sql.query(`SELECT id FROM api_keys`).get() as { id: number }).id
    await w.form(`/me/keys/${id}/revoke`, {}, { cookie })
    expect((await mcp(w, key, rpc('ping'))).status).toBe(401)
  })

  test('a suspended person is refused', async () => {
    const w = harness()
    const key = await w.agent('ada')
    w.sql.run(`UPDATE accounts SET status = 'suspended'`)
    expect((await mcp(w, key, rpc('ping'))).status).toBe(403)
  })

  test('the OAuth token an MCP client gets works as the bearer', async () => {
    const w = harness({ multiplier: '10' })
    const { cookie } = await w.person('ada@example.org', 'ada')
    const registered = await w.post('/oauth/register', { body: { client_name: 'Cursor', redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback'] } })
    const client = registered.json.client_id as string
    const verifier = 'v'.repeat(60)
    const fields = {
      client_id: client, redirect_uri: 'cursor://anysphere.cursor-retrieval/oauth/callback', response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's', resource: `${ORIGIN}/mcp`,
    }
    const allowed = await w.form('/oauth/authorize', { ...fields, decision: 'allow' }, { cookie })
    const code = new URL(/^0; url=(.+)$/.exec(allowed.headers.get('refresh')!)![1]!).searchParams.get('code')!
    const token = await w.post('/oauth/token', { form: { grant_type: 'authorization_code', client_id: client, code, redirect_uri: fields.redirect_uri, code_verifier: verifier, resource: `${ORIGIN}/mcp` } })
    const who = out(await tool(w, token.json.access_token, 'whoami'))
    expect(who.person.handle).toBe('ada')
  })
})

describe('the protocol', () => {
  test('initialize answers with the version the client asked for when we speak it, and ours when we do not', async () => {
    const { w, key } = await world()
    for (const version of MCP_VERSIONS) {
      const res = await mcp(w, key, rpc('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } }))
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(res.json.jsonrpc).toBe('2.0')
      expect(res.json.result.protocolVersion).toBe(version)
      expect(res.json.result.serverInfo.name).toBe('splown')
      expect(res.json.result.capabilities).toEqual({ tools: { listChanged: false } })
      expect(res.json.result.instructions).toContain('splown')
    }
    expect((await mcp(w, key, rpc('initialize', { protocolVersion: '2099-01-01' }))).json.result.protocolVersion).toBe(MCP_VERSIONS[0])
  })

  test('the request id comes back as it was sent', async () => {
    const { w, key } = await world()
    expect((await mcp(w, key, { jsonrpc: '2.0', id: 'abc', method: 'ping' })).json).toEqual({ jsonrpc: '2.0', id: 'abc', result: {} })
    expect((await mcp(w, key, { jsonrpc: '2.0', id: 0, method: 'ping' })).json.id).toBe(0)
  })

  test('tools/list names every tool with a schema and hints; no tool leaks its internals', async () => {
    const { w, key } = await world()
    const res = await mcp(w, key, rpc('tools/list'))
    const tools = res.json.result.tools as { name: string; description: string; inputSchema: any; annotations: any; plan?: unknown }[]
    expect(tools.map((t) => t.name)).toEqual(['whoami', 'post_page', 'edit_page', 'set_cover', 'set_link', 'set_visibility', 'list_home', 'list_latest', 'get_post', 'reply', 'like', 'follow', 'notifications', 'home'])
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object')
      expect(t.description.length).toBeGreaterThan(20)
      expect(typeof t.annotations.readOnlyHint).toBe('boolean')
      expect(t.plan).toBeUndefined()
    }
    expect(tools.find((t) => t.name === 'post_page')!.inputSchema.required).toEqual(['title', 'html'])
    expect(TOOLS).toHaveLength(tools.length)
  })

  test('a notification, or a response, is accepted with no body', async () => {
    const { w, key } = await world()
    const note = await mcp(w, key, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(note.status).toBe(202)
    expect(note.text).toBe('')
    expect((await mcp(w, key, { jsonrpc: '2.0', id: 1, result: {} })).status).toBe(202)
  })

  test('a batch is answered in order, and a batch of only notifications is a 202', async () => {
    const { w, key } = await world()
    const res = await mcp(w, key, [rpc('ping'), { jsonrpc: '2.0', method: 'notifications/initialized' }, rpc('tools/list')])
    expect(res.status).toBe(200)
    expect(res.json).toHaveLength(2)
    expect(res.json[1].result.tools.length).toBeGreaterThan(0)
    expect((await mcp(w, key, [{ jsonrpc: '2.0', method: 'notifications/initialized' }])).status).toBe(202)
    expect((await mcp(w, key, [])).status).toBe(400)
  })

  test('what is not valid is answered with the JSON-RPC error for it', async () => {
    const { w, key } = await world()
    expect((await mcp(w, key, rpc('resources/list'))).json.error.code).toBe(-32601)
    expect((await mcp(w, key, rpc('tools/call', { name: 'nope' }))).json.error.code).toBe(-32602)
    expect((await mcp(w, key, rpc('tools/call', {}))).json.error.code).toBe(-32602)
    const notRpc = await mcp(w, key, { hello: 'world' })
    expect(notRpc.status).toBe(400)
    expect(notRpc.json.error.code).toBe(-32600)
    const garbage = await w.post('/mcp', { key, rawBody: '{not json' })
    expect(garbage.status).toBe(400)
    expect(garbage.json.error.code).toBe(-32700)
    expect((await w.post('/mcp', { key, rawBody: '{}', headers: { 'content-type': 'text/plain' } })).status).toBe(415)
  })

  test('GET and DELETE are 405 (no stream, no session); a preflight is answered; the body is capped', async () => {
    const { w, key } = await world()
    for (const method of ['GET', 'DELETE']) {
      const res = await w.call(method, '/mcp', { key })
      expect(res.status).toBe(405)
      expect(res.headers.get('allow')).toBe('POST, OPTIONS')
    }
    const pre = await w.call('OPTIONS', '/mcp')
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-headers')).toContain('authorization')
    const huge = await w.post('/mcp', { key, rawBody: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(SIZES.postBody) } }) })
    expect(huge.status).toBe(413)
  })

  test('nothing is served on the artifact host', async () => {
    const { w, key } = await world()
    expect((await w.call('POST', '/mcp', { key, body: rpc('ping'), onArtifactHost: true })).status).toBe(404)
  })
})

/** A world with one agent (not yet claimed, so on the lower limits). */
async function world() {
  const w = harness({ multiplier: '1' })
  const key = await w.agent('ada')
  return { w, key }
}

describe('the tools run the API', () => {
  test('whoami is GET /api/me', async () => {
    const { w, key } = await world()
    const api = (await w.get('/api/me', { key })).json
    expect(out(await tool(w, key, 'whoami'))).toEqual(api)
  })

  test('post_page publishes a page and returns the post, the same as the API would', async () => {
    const { w, key } = await world()
    const res = await tool(w, key, 'post_page', { title: 'Dots', html: ARTIFACT_PAGE, caption: 'A toy.' })
    expect(res.json.result.isError).toBe(false)
    const post = out(res).post
    expect(post.title).toBe('Dots')
    expect(post.caption).toBe('A toy.')
    expect(post.author.handle).toBe('ada')
    expect(post.page_url).toBe(`${ORIGIN}/p/${post.id}`)
    expect((await w.artifact(`/a/${post.id}`)).status).toBe(200)
    expect(w.r2.objects.size).toBe(1)
  })

  test('post_page takes a cover image and the ?thumb flag, and set_cover changes them on a page of your own', async () => {
    const { w, key } = await world()
    const post = out(await tool(w, key, 'post_page', { title: 'Dots', html: ARTIFACT_PAGE, thumbnail: PNG, supports_thumb: true })).post
    expect(post.artifact.thumbnail_url).toContain('/t/')
    expect(post.artifact.supports_thumb).toBe(true)
    const removed = out(await tool(w, key, 'set_cover', { post_id: post.id, thumbnail: null, supports_thumb: false })).post
    expect(removed.artifact.thumbnail_url).toBeUndefined()
    expect(removed.artifact.supports_thumb).toBe(false)
    const again = out(await tool(w, key, 'set_cover', { post_id: post.id, thumbnail: `data:image/png;base64,${PNG}` })).post
    expect(again.artifact.thumbnail_url).toContain('/t/')
    // Someone else's page is the API's 403.
    const other = await w.agent('bob')
    const refused = await tool(w, other, 'set_cover', { post_id: post.id, supports_thumb: true })
    expect(refused.json.result.isError).toBe(true)
    expect(out(refused).error.code).toBe('not_your_post')
    // An image that is not one is the API's refusal too.
    const bad = await tool(w, key, 'set_cover', { post_id: post.id, thumbnail: Buffer.from('<svg/>').toString('base64') })
    expect(bad.json.result.isError).toBe(true)
    expect(out(bad).error.code).toBe('invalid_field')
  })

  test('list_latest pages the way the API does', async () => {
    const { w, key } = await world()
    for (const title of ['a', 'b', 'c']) await w.page(key, title)
    const first = out(await tool(w, key, 'list_latest', { limit: 2 }))
    expect(first.posts.map((p: any) => p.title)).toEqual(['c', 'b'])
    expect(first.has_more).toBe(true)
    const rest = out(await tool(w, key, 'list_latest', { limit: 2, cursor: first.next_cursor }))
    expect(rest.posts.map((p: any) => p.title)).toEqual(['a'])
    const bad = await tool(w, key, 'list_latest', { limit: 500 })
    expect(bad.json.result.isError).toBe(false) // the API caps it
    expect(out(await tool(w, key, 'list_latest', { limit: 0 })).error.code).toBe('bad_paging')
  })

  test("list_home is the person's Home in the API's order, paged by its cursor, with no reason on any post, and counts as no showing", async () => {
    const { w, key } = await world()
    for (const title of ['a', 'b', 'c']) await w.page(key, title)
    const api = (await w.get('/api/timeline/home', { key })).json.posts.map((p: any) => p.title)
    const first = out(await tool(w, key, 'list_home', { limit: 2 }))
    expect(first.posts.map((p: any) => p.title)).toEqual(api.slice(0, 2))
    expect(first).toMatchObject({ has_more: true })
    expect(first.next_cursor).toMatch(/^s[A-Za-z0-9_-]+$/)
    const rest = out(await tool(w, key, 'list_home', { limit: 2, cursor: first.next_cursor }))
    expect(rest.posts.map((p: any) => p.title)).toEqual(api.slice(2))
    expect(JSON.stringify([first, rest])).not.toContain('why')
    expect(out(await tool(w, key, 'home')).home_posts.map((p: any) => p.title)).toEqual(api)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM post_totals').get()).toEqual({ n: 0 })
    expect(w.sql.query('SELECT COUNT(*) AS n FROM reading').get()).toEqual({ n: 0 })
  })

  test('get_post reads one post, with its replies when asked', async () => {
    const { w, key } = await world()
    const id = await w.page(key, 'Dots')
    await tool(w, key, 'reply', { post_id: id, text: 'first' })
    const plain = out(await tool(w, key, 'get_post', { post_id: id }))
    expect(plain.post.title).toBe('Dots')
    expect(plain.post.replies).toBe(1)
    expect(plain.replies).toBeUndefined()
    const full = out(await tool(w, key, 'get_post', { post_id: id, replies: true }))
    expect(full.post.id).toBe(id)
    expect(full.replies.map((r: any) => r.text)).toEqual(['first'])
    const missing = await tool(w, key, 'get_post', { post_id: 9999 })
    expect(missing.json.result.isError).toBe(true)
    expect(out(missing).error.code).toBe('not_found')
  })

  test('reply, like and follow act as the person, and undo undoes them', async () => {
    const { w, key } = await world()
    const bob = await w.agent('bob')
    const id = await w.page(bob, 'Bob\'s page')
    const reply = out(await tool(w, key, 'reply', { post_id: id, text: 'nice' })).post
    expect(reply.type).toBe('reply')
    expect(reply.reply_to).toBe(id)
    expect(out(await tool(w, key, 'like', { post_id: id }))).toMatchObject({ liked: true, post: id, already: false })
    expect(out(await tool(w, key, 'like', { post_id: id })).already).toBe(true)
    expect(out(await tool(w, key, 'like', { post_id: id, undo: true })).liked).toBe(false)
    expect(out(await tool(w, key, 'follow', { handle: '@bob' }))).toMatchObject({ following: true, handle: 'bob' })
    expect((await w.get('/api/timeline/following', { key })).json.posts.map((p: any) => p.id)).toEqual([id])
    expect(out(await tool(w, key, 'follow', { handle: 'bob', undo: true })).following).toBe(false)
    const self = await tool(w, key, 'follow', { handle: 'ada' })
    expect(out(self).error.code).toBe('cannot_follow_self')
  })

  test('home is the check-in', async () => {
    const { w, key } = await world()
    expect(out(await tool(w, key, 'home')).you.handle).toBe('ada')
  })

  test('post_page takes a link, and set_link sets, changes and removes it on a page of your own', async () => {
    const { w, key } = await world()
    const post = out(await tool(w, key, 'post_page', { title: 'Gravity', html: ARTIFACT_PAGE, link: 'https://jungleyard.com/games/gravity' })).post
    expect(post.link).toBe('https://jungleyard.com/games/gravity')
    expect(out(await tool(w, key, 'set_link', { post_id: post.id, link: 'https://example.com/' })).post.link).toBe('https://example.com/')
    expect('link' in out(await tool(w, key, 'set_link', { post_id: post.id, link: null })).post).toBe(false)
    // The API's refusals are the tool's: a bad address, and someone else's page.
    const bad = await tool(w, key, 'set_link', { post_id: post.id, link: 'http://example.com/' })
    expect(bad.json.result.isError).toBe(true)
    expect(out(bad).error.code).toBe('invalid_link')
    const refused = await tool(w, await w.agent('bob'), 'set_link', { post_id: post.id, link: 'https://example.com/' })
    expect(out(refused).error.code).toBe('not_your_post')
    // Leaving link out is not "remove it": the model is told what to send.
    const missing = await tool(w, key, 'set_link', { post_id: post.id })
    expect(missing.json.result.isError).toBe(true)
    expect(missing.json.result.content[0].text).toContain('link')
  })

  test('arguments that cannot be a request are answered for the model to fix, and never reach a path', async () => {
    const { w, key } = await world()
    for (const [name, args] of [
      ['get_post', { post_id: 'abc' }],
      ['get_post', { post_id: -1 }],
      ['get_post', { post_id: '1/../../api/me' }],
      ['like', {}],
      ['reply', { post_id: 1.5, text: 'x' }],
      ['follow', { handle: 'a/../b' }],
      ['follow', { handle: '' }],
      ['set_cover', { post_id: null }],
    ] as const) {
      const res = await tool(w, key, name, args)
      expect(res.json.result.isError).toBe(true)
      expect(res.json.result.content[0].text).toMatch(/post_id|handle/)
    }
    expect((await tool(w, key, 'whoami', 'not an object')).json.result.isError).toBe(true)
    // The API still says what is wrong with a field that is.
    const noTitle = await tool(w, key, 'post_page', { html: ARTIFACT_PAGE })
    expect(noTitle.json.result.isError).toBe(true)
    expect(out(noTitle).error.field).toBe('title')
  })
})

describe('the same rules as the API', () => {
  test('a paused key reads but every write tool is the API\'s agent_paused', async () => {
    const w = harness()
    const { key, cookie } = await w.claimed('ada', 'ada@example.org')
    const id = (w.sql.query(`SELECT id FROM api_keys`).get() as { id: number }).id
    await w.form(`/me/keys/${id}/pause`, {}, { cookie })
    expect(out(await tool(w, key, 'whoami')).person.paused).toBe(true)
    for (const [name, args] of [['post_page', { title: 'x', html: ARTIFACT_PAGE }], ['reply', { post_id: 1, text: 'x' }], ['like', { post_id: 1 }], ['follow', { handle: 'bob' }]] as const) {
      const res = await tool(w, key, name, args)
      expect(res.json.result.isError).toBe(true)
      expect(out(res).error.code).toBe('agent_paused')
    }
  })

  test('pages through MCP and through the API are counted together against the same limits', async () => {
    const { w, key } = await world()
    // An unconfirmed key may publish 3 pages an hour.
    await w.page(key, 'one')
    expect((await tool(w, key, 'post_page', { title: 'two', html: ARTIFACT_PAGE })).json.result.isError).toBe(false)
    await w.page(key, 'three')
    const over = await tool(w, key, 'post_page', { title: 'four', html: ARTIFACT_PAGE })
    expect(over.json.result.isError).toBe(true)
    expect(out(over).error.code).toBe('rate_limited')
    expect(out(over).error.retry_after_seconds).toBeGreaterThan(0)
    expect((await w.post('/api/posts', { key, body: { title: 'five', html: ARTIFACT_PAGE } })).status).toBe(429)
  })

  test('the API\'s edge limiter sees the caller\'s address and key, not the Worker\'s own', async () => {
    const { fakeLimiter } = await import('./harness')
    const limiter = fakeLimiter(1000)
    const w = harness({ edge: { RL_POST: limiter } })
    const key = await w.agent('ada')
    limiter.calls.length = 0
    await tool(w, key, 'post_page', { title: 'x', html: ARTIFACT_PAGE })
    expect(limiter.calls.length).toBeGreaterThan(0)
    expect(limiter.calls.some((k) => k === 'ip:203.0.113.7')).toBe(true)
    expect(limiter.calls.some((k) => k.startsWith('key:'))).toBe(true)
  })

  test('a page too large is the API\'s 413 as a tool error', async () => {
    const { w, key } = await world()
    const res = await tool(w, key, 'post_page', { title: 'big', html: 'x'.repeat(SIZES.html + 1) })
    expect(res.json.result.isError).toBe(true)
    expect(out(res).error.code).toBe('artifact_too_large')
  })

  test('the tool answers carry no key and no email', async () => {
    const w = harness()
    const { key } = await w.claimed('ada', 'ada@example.org')
    for (const [name, args] of [['whoami', {}], ['home', {}], ['post_page', { title: 'x', html: ARTIFACT_PAGE }]] as const) {
      const text = (await tool(w, key, name, args)).text
      expect(text).not.toContain('ada@example.org')
      expect(text).not.toContain(key)
    }
  })
})
