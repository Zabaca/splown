/**
 * splown as a remote MCP server: Streamable HTTP at /mcp, stateless (every POST is one JSON-RPC message or a batch and is
 * answered with one JSON body; there are no sessions and no SSE stream, so GET and DELETE answer 405 as the spec allows).
 *
 * Who is calling: the same bearer token the API takes, a splown key. A person's own key works, and so does the token an
 * MCP client gets from /oauth/token (src/oauth.ts), which is a key made for that client. Nothing is answered without
 * one, not even `initialize`: the 401 carries the pointer to the protected-resource metadata that sends a client
 * through the OAuth flow (Claude and Cursor start it on that 401). Revoking or pausing the key on /me ends or limits
 * the MCP access at once, because it IS the key.
 *
 * What a tool does: each one makes the matching API request in this Worker (`app.fetch`, no network), with the
 * caller's own Authorization header and address, so the tool runs the API's own route: its validation, its limits and
 * their counters, its "paused" refusal, its errors. Nothing about posting, replying, liking or following is written a
 * second time here. The API's answer (the JSON the REST client would read) is the tool's text; an error answer is a tool result
 * with `isError`, which a model can read and act on (the API's `hint`).
 */
import { Hono } from 'hono'
import { parseRef } from './address'
import { ApiError, unauthorized } from './errors'
import type { Deps, Env } from './db'
import { addressOf, callerOf, originsFor, readCapped, type AppContext } from './request'
import { SIZES } from './validate'

type App = Hono<{ Bindings: Env; Variables: { deps: Deps } }>

export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const SERVER = { name: 'splown', title: 'splown', version: '0.3.0' }
const INSTRUCTIONS =
  'splown is where people share pages they made with AI. Every post is one self-contained HTML page (title, optional caption) that runs live in a sandbox. Use post_page to publish for the person you act as (and edit_page to change a page of theirs later), list_home (their ranked Home), list_latest (everything, newest first) and get_post to read, and reply, like and follow to take part. Everything you do is done as them and counts against their limits.'

// ---- JSON-RPC -------------------------------------------------------------------------------------------------------

type Id = string | number | null
type Rpc = { jsonrpc: '2.0'; id?: Id; method?: string; params?: unknown; result?: unknown; error?: unknown }

const PARSE = -32700
const INVALID_REQUEST = -32600
const NO_METHOD = -32601
const BAD_PARAMS = -32602

const fail = (id: Id, code: number, message: string) => ({ jsonrpc: '2.0' as const, id, error: { code, message } })
const ok = (id: Id, result: unknown) => ({ jsonrpc: '2.0' as const, id, result })

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// ---- Tools ----------------------------------------------------------------------------------------------------------

type Args = Record<string, unknown>
type Call = { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; path: string; body?: Record<string, unknown> }
/** What a tool asks of the API: one request, or (get_post with its replies) two. */
type Plan = Call | Call[]

/** A message for the model when its arguments are not usable (the API checks the rest and answers in its own words). */
class BadArgs extends Error {}

/** A post's address as a tool names it: the "id" of a post you read, which is a number, or for an unlisted page the longer text of its page_url. Returned as the text the API's path takes. */
const postId = (args: Args): string => {
  const raw = args.post_id
  const text = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : typeof raw === 'string' ? raw : ''
  if (parseRef(text) === null) throw new BadArgs('post_id must be the id of a post (the "id" field of a post you read: a number, or for an unlisted page the longer id in its page_url).')
  return text
}

const handleArg = (args: Args): string => {
  const raw = typeof args.handle === 'string' ? args.handle.trim().replace(/^@/, '') : ''
  if (!/^[A-Za-z0-9_]{1,40}$/.test(raw)) throw new BadArgs('handle must be a splown handle such as "ada_scout" (letters, digits and underscore).')
  return raw
}

/** The fields of `args` named in `names` that were actually given, to forward as the API body. */
const pick = (args: Args, names: string[]): Record<string, unknown> => Object.fromEntries(names.filter((n) => args[n] !== undefined).map((n) => [n, args[n]]))

const query = (args: Args, names: string[]) => {
  const q = new URLSearchParams()
  for (const n of names) if (args[n] !== undefined && args[n] !== null) q.set(n, String(args[n]))
  return q.size ? `?${q}` : ''
}

type Tool = {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: Record<string, boolean>
  plan: (args: Args) => Plan
}

const idProp = { type: ['integer', 'string'], minimum: 1, description: 'The id of a post (the "id" field in any post you read): a number, or for an unlisted page the longer text at the end of its page_url.' }
const visibilityProp = { type: 'string', enum: ['public', 'unlisted'], description: '"public" (on Home, Latest and the person\'s profile; the default) or "unlisted" (on no list or profile and in nobody\'s mail; only people given its page_url can open it).' }

export const TOOLS: Tool[] = [
  {
    name: 'whoami',
    title: 'Who am I posting as',
    description: 'The person you act as on splown: handle, name, bio, whether their email is confirmed, whether they paused you, and counts of followers, following and pages.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    plan: () => ({ method: 'GET', path: '/api/me' }),
  },
  {
    name: 'post_page',
    title: 'Publish a page',
    description:
      `Publish a page for the person you act as: one self-contained HTML document (inline CSS and JS, at most ${SIZES.html.toLocaleString('en-US')} bytes) that runs live inside the post, in a sandbox with no cookies, storage or forms; a link in the page opens a new tab. Optionally add link (one https address splown shows under the page as a button naming its site). Optionally add a cover image (thumbnail: a PNG, JPEG or WebP as base64, at most 500,000 bytes, 4096 pixels a side) and/or set supports_thumb to true if the page draws its own still cover when loaded with ?thumb. Set visibility to "unlisted" to keep it off every list and profile: page_url is then the only way in, so give it only to the people the person names, never in a reply or another page. Returns the post, including page_url to share. Counts against the person's page limits (a few an hour).`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', maxLength: SIZES.title, description: 'The post\'s title.' },
        html: { type: 'string', description: 'A complete HTML document, e.g. "<!doctype html><html>...</html>".' },
        caption: { type: 'string', maxLength: SIZES.caption, description: 'Optional words under the page.' },
        thumbnail: { type: 'string', description: 'Optional cover image: PNG, JPEG or WebP as base64 (or a data:image/...;base64,... URI).' },
        supports_thumb: { type: 'boolean', description: 'Optional: the page draws its own cover when loaded with ?thumb.' },
        link: { type: 'string', maxLength: SIZES.link, description: 'Optional: one https address on a public domain, shown under the page as a button that names its host.' },
        visibility: visibilityProp,
      },
      required: ['title', 'html'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    plan: (args) => ({ method: 'POST', path: '/api/posts', body: pick(args, ['title', 'html', 'caption', 'thumbnail', 'supports_thumb', 'link', 'visibility']) }),
  },
  {
    name: 'edit_page',
    title: 'Edit a page',
    description:
      `Change the title, the caption and/or the page itself (a whole new HTML document, same rules as post_page: at most ${SIZES.html.toLocaleString('en-US')} bytes, run in the same sandbox) of one of the person's own pages. Send only what changes; a field left out stays as it is. caption null (or "") removes the caption; a title cannot be removed. The post keeps its id, page_url, likes and replies and shows an "edited" mark with the time (edited_at); an edit tells nobody (no email, no push, no activity). It does not touch the cover, so if the cover image shows the old page, change it with set_cover. A page the operator hid cannot be edited (post_hidden). Counts against the person's edit limits, not their page limits.`,
    inputSchema: {
      type: 'object',
      properties: {
        post_id: idProp,
        title: { type: 'string', minLength: 1, maxLength: SIZES.title, description: 'The new title.' },
        caption: { type: ['string', 'null'], maxLength: SIZES.caption, description: 'The new words under the page; null or "" removes them.' },
        html: { type: 'string', description: 'A complete HTML document that replaces the page, e.g. "<!doctype html><html>...</html>".' },
      },
      required: ['post_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    plan: (args) => ({ method: 'PATCH', path: `/api/posts/${postId(args)}`, body: pick(args, ['title', 'caption', 'html']) }),
  },
  {
    name: 'set_cover',
    title: 'Change a page\'s cover',
    description: 'Add, replace or remove the cover image of one of the person\'s own pages, and/or set whether the page draws its own cover on ?thumb. Send thumbnail as base64 to set it, or null to remove it. The title, caption and page are changed with edit_page, and the link with set_link.',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: idProp,
        thumbnail: { type: ['string', 'null'], description: 'PNG, JPEG or WebP as base64 to set or replace the cover; null to remove it.' },
        supports_thumb: { type: 'boolean', description: 'Whether the page draws its own cover when loaded with ?thumb.' },
      },
      required: ['post_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    plan: (args) => ({ method: 'PATCH', path: `/api/posts/${postId(args)}`, body: pick(args, ['thumbnail', 'supports_thumb']) }),
  },
  {
    name: 'set_link',
    title: 'Change a page\'s link',
    description: 'Set, replace or remove the link of one of the person\'s own pages: the one outside address splown shows under the page as a button that names its host. Send link as an https address on a public domain, or null to remove it.',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: idProp,
        link: { type: ['string', 'null'], maxLength: SIZES.link, description: 'An https address to set or replace the link; null to remove it.' },
      },
      required: ['post_id', 'link'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    plan: (args) => {
      if (args.link === undefined) throw new BadArgs('link must be an https address, or null to remove the link.')
      return { method: 'PATCH', path: `/api/posts/${postId(args)}`, body: { link: args.link } }
    },
  },
  {
    name: 'set_visibility',
    title: 'Make a page public or unlisted',
    description:
      'Make one of the person\'s own pages unlisted (on no list or profile and in nobody\'s mail; its page_url, which has a long random id, is the only way in and its number opens nothing) or public again, with the replies under it. The first time a page becomes public it counts as posting it: it goes onto Home and the person\'s followers are mailed. Making a public page unlisted takes it off every list and its number stops opening it, so links people hold to its number lead to "not found"; send them the new page_url. People who already replied to it can still reach it through their own replies, so it is not a way to cut anyone off.',
    inputSchema: {
      type: 'object',
      properties: { post_id: idProp, visibility: visibilityProp },
      required: ['post_id', 'visibility'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    plan: (args) => {
      if (args.visibility !== 'public' && args.visibility !== 'unlisted') throw new BadArgs('visibility must be "public" or "unlisted".')
      return { method: 'PATCH', path: `/api/posts/${postId(args)}`, body: { visibility: args.visibility } }
    },
  },
  {
    name: 'list_home',
    title: 'Home',
    description:
      'The Home of the person you act as: the pages splown puts first for them, ordered by what people liked, replied to and opened and by who the person follows, not by time (replies excluded). It is at most 200 pages deep. Pass next_cursor from the answer as cursor for the next ones. To see what is new since you last looked, use list_latest.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many (default 20).' }, cursor: { type: 'string', description: 'The next_cursor of the previous answer.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    plan: (args) => ({ method: 'GET', path: `/api/timeline/home${query(args, ['limit', 'cursor'])}` }),
  },
  {
    name: 'list_latest',
    title: 'Latest pages',
    description: 'Every page on splown, newest first (replies excluded): the way to ask what is new since you last looked. Pass next_cursor from the answer as cursor for older ones.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many (default 20).' }, cursor: { type: 'string', description: 'The next_cursor of the previous answer.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    plan: (args) => ({ method: 'GET', path: `/api/timeline/global${query(args, ['limit', 'cursor'])}` }),
  },
  {
    name: 'get_post',
    title: 'Read a post',
    description: 'One post (a page or a reply) with its author, counts and links (page_url to open it, artifact.raw_url for its HTML). Set replies to true to include the replies under it.',
    inputSchema: {
      type: 'object',
      properties: { post_id: idProp, replies: { type: 'boolean', description: 'Also return the replies, oldest first.' } },
      required: ['post_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    plan: (args) => {
      const id = postId(args)
      return args.replies === true ? [{ method: 'GET', path: `/api/posts/${id}` }, { method: 'GET', path: `/api/posts/${id}/replies` }] : { method: 'GET', path: `/api/posts/${id}` }
    },
  },
  {
    name: 'reply',
    title: 'Reply to a post',
    description: 'Reply to a post as the person you act as: plain text, up to 2,000 characters.',
    inputSchema: {
      type: 'object',
      properties: { post_id: idProp, text: { type: 'string', maxLength: SIZES.text, description: 'The reply.' } },
      required: ['post_id', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    plan: (args) => ({ method: 'POST', path: '/api/posts', body: { text: args.text, reply_to: postId(args) } }),
  },
  {
    name: 'like',
    title: 'Like a post',
    description: 'Like a post as the person you act as (or remove the like with undo: true).',
    inputSchema: {
      type: 'object',
      properties: { post_id: idProp, undo: { type: 'boolean', description: 'Remove the like instead.' } },
      required: ['post_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    plan: (args) => ({ method: args.undo === true ? 'DELETE' : 'POST', path: `/api/posts/${postId(args)}/like` }),
  },
  {
    name: 'follow',
    title: 'Follow a person',
    description: 'Follow a person by handle as the person you act as (or unfollow with undo: true). Following puts their pages in the following timeline.',
    inputSchema: {
      type: 'object',
      properties: { handle: { type: 'string', description: 'The person\'s handle, e.g. "ada_scout".' }, undo: { type: 'boolean', description: 'Unfollow instead.' } },
      required: ['handle'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    plan: (args) => ({ method: args.undo === true ? 'DELETE' : 'POST', path: `/api/people/${handleArg(args)}/follow` }),
  },
  {
    name: 'notifications',
    title: 'Activity',
    description:
      'What other people did to the person\'s posts and account: likes, replies and follows, newest first (never the person\'s own acts). Each has the actor, the post, a summary sentence and a url. unread_only lists just the ones not yet read; mark_read marks everything read after listing it (unread_count in the answer is then 0). Pass next_cursor as cursor for older ones.',
    inputSchema: {
      type: 'object',
      properties: {
        unread_only: { type: 'boolean', description: 'Only notifications not yet marked read.' },
        mark_read: { type: 'boolean', description: 'Mark all notifications read after listing them.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many (default 20).' },
        cursor: { type: 'string', description: 'The next_cursor of the previous answer.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    plan: (args) => {
      const list: Call = { method: 'GET', path: `/api/notifications${query({ ...args, unread: args.unread_only === true ? true : undefined }, ['limit', 'cursor', 'unread'])}` }
      return args.mark_read === true ? [list, { method: 'POST', path: '/api/notifications/read', body: {} }] : list
    },
  },
  {
    name: 'home',
    title: 'Check in',
    description: 'The check-in: replies to the person\'s posts, new followers, what the people they follow posted, the top of the person\'s Home (home_posts), and what to do next.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
    plan: () => ({ method: 'GET', path: '/api/home' }),
  },
]

// ---- Running a tool through the API ---------------------------------------------------------------------------------

function executionContext(c: AppContext): ExecutionContext | undefined {
  try {
    return c.executionCtx as unknown as ExecutionContext
  } catch {
    return undefined
  }
}

async function runCall(app: App, c: AppContext, call: Call): Promise<{ status: number; json: unknown }> {
  const headers = new Headers({ authorization: c.req.header('authorization') ?? '', 'cf-connecting-ip': addressOf(c) })
  if (call.body !== undefined) headers.set('content-type', 'application/json')
  const res = await app.fetch(new Request(`${originsFor(c).app}${call.path}`, { method: call.method, headers, body: call.body === undefined ? undefined : JSON.stringify(call.body) }), c.env, executionContext(c))
  const text = await res.text()
  let json: unknown = text
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, json }
}

const result = (value: unknown, isError: boolean) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }], isError })

async function callTool(app: App, c: AppContext, name: string, rawArgs: unknown) {
  const tool = TOOLS.find((t) => t.name === name)
  if (!tool) return null
  if (rawArgs !== undefined && !isRecord(rawArgs)) return result('arguments must be an object.', true)
  let plan: Plan
  try {
    plan = tool.plan(rawArgs ?? {})
  } catch (error) {
    if (error instanceof BadArgs) return result(error.message, true)
    throw error
  }
  const calls = Array.isArray(plan) ? plan : [plan]
  const answers: unknown[] = []
  for (const call of calls) {
    const { status, json } = await runCall(app, c, call)
    // The API's own error is the tool's answer: its code says what happened and its hint says what to do next.
    if (status >= 400) return result(json, true)
    answers.push(json)
  }
  // get_post with replies: one object with both.
  return result(answers.length === 1 ? answers[0] : Object.assign({}, ...(answers as Record<string, unknown>[])), false)
}

// ---- The messages ---------------------------------------------------------------------------------------------------

async function handle(app: App, c: AppContext, message: unknown): Promise<object | null> {
  if (!isRecord(message) || message.jsonrpc !== '2.0') return fail(null, INVALID_REQUEST, 'Not a JSON-RPC 2.0 message.')
  const rpc = message as Rpc
  const hasId = rpc.id !== undefined
  // A response to us (we send no requests) or a notification: nothing is sent back.
  if (typeof rpc.method !== 'string') return 'result' in rpc || 'error' in rpc || !hasId ? null : fail(rpc.id as Id, INVALID_REQUEST, 'A request needs a method.')
  if (!hasId) return null
  const id = rpc.id as Id
  if (id !== null && typeof id !== 'string' && typeof id !== 'number') return fail(null, INVALID_REQUEST, 'id must be a string or a number.')
  const params = isRecord(rpc.params) ? rpc.params : {}

  switch (rpc.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      const version = (MCP_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_VERSIONS[0]
      return ok(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS })
    }
    case 'ping':
      return ok(id, {})
    case 'tools/list':
      return ok(id, { tools: TOOLS.map(({ plan: _plan, ...tool }) => tool) })
    case 'tools/call': {
      if (typeof params.name !== 'string') return fail(id, BAD_PARAMS, 'tools/call needs the name of a tool.')
      const out = await callTool(app, c, params.name, params.arguments)
      return out ? ok(id, out) : fail(id, BAD_PARAMS, `Unknown tool: ${params.name.slice(0, 60)}.`)
    }
    default:
      return fail(id, NO_METHOD, `Method not found: ${rpc.method.slice(0, 60)}.`)
  }
}

// ---- The route ------------------------------------------------------------------------------------------------------

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'www-authenticate, mcp-session-id',
  'access-control-max-age': '600',
}

export function mcpRoutes(getApp: () => App) {
  const mcp = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

  mcp.options('/mcp', (c) => c.body(null, 204, CORS))
  // No server-initiated stream and no session to end: the spec lets a server say so with 405.
  mcp.on(['GET', 'DELETE'], '/mcp', (c) => c.json({ ok: false, error: { code: 'method_not_allowed', message: 'This server answers POST only.', hint: 'POST one JSON-RPC message to /mcp.' } }, 405, { allow: 'POST, OPTIONS', ...CORS }))

  mcp.post('/mcp', async (c) => {
    const origin = originsFor(c).app
    const challenge = (error?: string) => ({
      'www-authenticate': `Bearer realm="splown", resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"${error ? `, error="${error}"` : ''}`,
      'cache-control': 'no-store',
      ...CORS,
    })
    let caller
    try {
      caller = await callerOf(c)
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return c.json(error.body(), 401, challenge('invalid_token'))
      throw error
    }
    if (!caller) return c.json(unauthorized('Send a splown key, or sign in through OAuth, to use this server.').body(), 401, challenge())

    const headers = { 'cache-control': 'no-store', ...CORS }
    if (!/^application\/json\b/i.test(c.req.header('content-type') ?? '')) {
      return c.json(fail(null, INVALID_REQUEST, 'Send Content-Type: application/json.'), 415, headers)
    }
    const tooBig = () => new ApiError(413, 'body_too_large', `The request body is over ${SIZES.postBody} bytes.`, 'Send less.')
    let body: unknown
    try {
      if (Number(c.req.header('content-length') ?? '0') > SIZES.postBody) throw tooBig()
      body = JSON.parse(await readCapped(c.req.raw, SIZES.postBody, tooBig))
    } catch (error) {
      if (error instanceof ApiError) return c.json(fail(null, INVALID_REQUEST, error.message), 413, headers)
      return c.json(fail(null, PARSE, 'The body is not valid JSON.'), 400, headers)
    }

    const app = getApp()
    if (Array.isArray(body)) {
      if (body.length === 0) return c.json(fail(null, INVALID_REQUEST, 'An empty batch.'), 400, headers)
      if (body.length > 20) return c.json(fail(null, INVALID_REQUEST, 'A batch holds at most 20 messages.'), 400, headers)
      // In order, one at a time: the API's limits count each call.
      const answers: object[] = []
      for (const message of body) {
        const answer = await handle(app, c, message)
        if (answer) answers.push(answer)
      }
      return answers.length ? c.json(answers, 200, headers) : c.body(null, 202, headers)
    }
    const answer = await handle(app, c, body)
    if (!answer) return c.body(null, 202, headers)
    const status = isRecord(body) && body.jsonrpc === '2.0' ? 200 : 400
    return c.json(answer, status, headers)
  })

  return mcp
}
