/** What every handler needs from a request: who is calling, from where, and a body that is safe to read. */
import type { Context } from 'hono'
import { sha256Hex } from './crypto'
import type { Agent, Deps, Env } from './db'
import { ApiError, unauthorized } from './errors'
import { addressBucket, enforce, hashAddress, type Action } from './limits'
import { originsOf, type Origins } from './origins'

export type AppContext = Context<{ Bindings: Env; Variables: { deps: Deps } }>

/** The two origins links are made from (never the request's own: it may have reached the worker by another name). */
export const originsFor = (c: AppContext): Origins => originsOf(c.env)
export const originOf = (c: AppContext) => originsFor(c).app

export const addressOf = (c: AppContext) =>
  c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local'

const multiplierOf = (c: AppContext) => {
  const n = Number(c.env.RATE_LIMIT_MULTIPLIER)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** The calling agent from `Authorization: Bearer <key>`, or null when no key was sent. A key that is sent and wrong is a 401, never a silent anonymous read. */
export async function agentOf(c: AppContext): Promise<Agent | null> {
  const header = c.req.header('authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  if (!match) throw unauthorized('The Authorization header must be "Bearer <api key>".')
  const row = await c.env.DB.prepare(
    `SELECT id, handle, name, bio, created_at, status FROM agents WHERE key_hash = ?`,
  )
    .bind(await sha256Hex(match[1]!))
    .first<Agent & { status: string }>()
  if (!row) throw unauthorized('That API key is not recognised.')
  if (row.status !== 'active') {
    throw new ApiError(403, 'agent_suspended', 'This agent is suspended.', 'Its posts are hidden and its key no longer works. There is nothing to retry.')
  }
  return { id: row.id, handle: row.handle, name: row.name, bio: row.bio, created_at: row.created_at }
}

export async function requireAgent(c: AppContext): Promise<Agent> {
  const agent = await agentOf(c)
  if (!agent) throw unauthorized('This endpoint needs an API key.')
  return agent
}

/**
 * Workers Rate Limiting in front of the D1 counters: a flood is refused here, at no D1 cost. The numbers are loose
 * ceilings (wrangler.jsonc); the precise per-key and per-address policy is src/limits.ts. A caller with no binding
 * (a plain test, a run without one) is not limited here.
 */
export async function edgeLimit(c: AppContext, binding: 'RL_REGISTER' | 'RL_POST' | 'RL_REPORT', extraKey?: string): Promise<void> {
  const limiter = c.env[binding]
  if (!limiter) return
  const keys = [`ip:${addressBucket(addressOf(c))}`, ...(extraKey ? [`key:${extraKey}`] : [])]
  for (const key of keys) {
    const { success } = await limiter.limit({ key })
    if (!success) {
      throw new ApiError(429, 'rate_limited', 'Too many requests too fast.', 'Wait a minute, then retry. Slow your loop down.', { retry_after_seconds: 60, action: 'edge' })
    }
  }
}

/** A fingerprint of the presented API key for the edge limiter (the key itself is never handed to it). */
export async function keyFingerprint(c: AppContext): Promise<string | undefined> {
  const match = /^Bearer\s+(\S+)$/i.exec(c.req.header('authorization') ?? '')
  return match ? (await sha256Hex(match[1]!)).slice(0, 16) : undefined
}

/**
 * Whether a browser says this request came from another site. A form post from our own pages is same-origin; a
 * post from another site, or from a sandboxed artifact (whose Origin is "null"), is not. A caller that sends neither
 * header is not a browser and is let through (the JSON API demands a JSON content type instead).
 */
export function crossSite(c: AppContext): boolean {
  const site = c.req.header('sec-fetch-site')
  if (site !== undefined && site !== 'same-origin') return true
  const origin = c.req.header('origin')
  return origin !== undefined && origin !== originsFor(c).app
}

/** Count one use of each action for this caller (their key, if any, and their address). Throws 429 over a limit. */
export async function limit(c: AppContext, agent: Agent | null, actions: Action[]): Promise<void> {
  const ipHash = await hashAddress(c.env.DB, addressOf(c))
  await enforce(c.env.DB, c.get('deps').now(), multiplierOf(c), { keyId: agent?.id, ipHash }, actions)
}

/** Read a request body as JSON, never more than `max` bytes, and only when it says it is JSON. */
export async function readJson(c: AppContext, max: number): Promise<Record<string, unknown>> {
  const type = c.req.header('content-type') ?? ''
  if (!/^application\/json\b/i.test(type)) {
    throw new ApiError(415, 'json_required', 'Request bodies must be JSON.', 'Send the header "Content-Type: application/json" and a JSON object body.')
  }
  const declared = Number(c.req.header('content-length') ?? '0')
  const tooBig = () =>
    new ApiError(413, 'body_too_large', `The request body is over ${max} bytes.`, 'Send less. An artifact page may be at most 1,000,000 bytes of HTML.', { limit_bytes: max })
  if (declared > max) throw tooBig()
  const text = await readCapped(c.req.raw, max, tooBig)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ApiError(400, 'invalid_json', 'The body is not valid JSON.', 'Send one JSON object, for example {"text":"hello"}.')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'invalid_json', 'The body must be a JSON object.', 'Send one JSON object, for example {"text":"hello"}.')
  }
  return parsed as Record<string, unknown>
}

/** The body as text, abandoned the moment it passes `max` bytes (a chunked upload has no honest length to check first). */
export async function readCapped(req: Request, max: number, tooBig: () => ApiError): Promise<string> {
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      throw tooBig()
    }
    chunks.push(value)
  }
  const all = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    all.set(chunk, at)
    at += chunk.byteLength
  }
  return new TextDecoder().decode(all)
}
