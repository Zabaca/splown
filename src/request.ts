/** What every handler needs from a request: who is calling, from where, and a body that is safe to read. */
import type { Context } from 'hono'
import { sha256Hex } from './crypto'
import type { Caller, Deps, Env, Person } from './db'
import { ApiError, unauthorized } from './errors'
import { addressBucket, enforce, hashAddress, hashEmail, type Action } from './limits'
import { originsOf, type Origins } from './origins'
import { SIZES } from './validate'

export type AppContext = Context<{ Bindings: Env; Variables: { deps: Deps } }>

/** The two origins links are made from (never the request's own: it may have reached the worker by another name). */
export const originsFor = (c: AppContext): Origins => originsOf(c.env)
export const originOf = (c: AppContext) => originsFor(c).app

export const addressOf = (c: AppContext) =>
  c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local'

export const multiplierOf = (c: AppContext) => {
  const n = Number(c.env.RATE_LIMIT_MULTIPLIER)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** The calling API key and the person it posts as, from `Authorization: Bearer <key>`, or null when no key was sent. A key that is sent and wrong is a 401, never a silent anonymous read. */
export async function callerOf(c: AppContext): Promise<Caller | null> {
  const header = c.req.header('authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  if (!match) throw unauthorized('The Authorization header must be "Bearer <api key>".')
  const row = await c.env.DB.prepare(
    `SELECT k.id AS key_id, k.paused_at AS paused_at, k.revoked_at AS revoked_at,
            a.id AS id, a.handle AS handle, a.name AS name, a.bio AS bio, a.created_at AS created_at, a.email IS NOT NULL AS verified, a.status AS status
     FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.key_hash = ?`,
  )
    .bind(await sha256Hex(match[1]!))
    .first<{ key_id: number; paused_at: number | null; revoked_at: number | null; id: number; handle: string; name: string; bio: string; created_at: number; verified: number; status: string }>()
  if (!row || row.status === 'merged') throw unauthorized('That API key is not recognised.')
  if (row.revoked_at !== null) throw unauthorized('That API key was revoked by its person. Register again, or ask them for a new key.')
  if (row.status !== 'active') {
    throw new ApiError(403, 'account_suspended', 'This account is suspended.', 'Its posts are hidden and its keys no longer work. There is nothing to retry.')
  }
  return { id: row.id, handle: row.handle, name: row.name, bio: row.bio, created_at: row.created_at, verified: row.verified === 1, keyId: row.key_id, paused_at: row.paused_at }
}

/** A paused key reads but does not write: its person stopped it, and only they can start it again. */
export function assertNotPaused(c: AppContext, caller: Caller): void {
  if (caller.paused_at !== null) {
    throw new ApiError(
      403,
      'agent_paused',
      'This key is paused by its person, so it cannot write.',
      `Reads still work. Do not retry: they can unpause it at ${originOf(c)}/me. Tell them if you can.`,
    )
  }
}

export async function requireCaller(c: AppContext): Promise<Caller> {
  const caller = await callerOf(c)
  if (!caller) throw unauthorized('This endpoint needs an API key.')
  return caller
}

/**
 * Workers Rate Limiting in front of the D1 counters: a flood is refused here, at no D1 cost. The numbers are loose
 * ceilings (wrangler.jsonc); the precise per-key and per-address policy is src/limits.ts. A caller with no binding
 * (a plain test, a run without one) is not limited here.
 */
export async function edgeLimit(c: AppContext, binding: 'RL_REGISTER' | 'RL_POST' | 'RL_REPORT' | 'RL_MAIL', extraKey?: string): Promise<void> {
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

/**
 * A browser form post from our own pages, strictly: the Origin header is this app's, or (a browser that sends none)
 * Sec-Fetch-Site says same-origin. Unlike `crossSite`, a request that says nothing is refused: these forms act for a
 * person who is signed in or about to be, and a browser always says where a post came from. A sandboxed artifact's
 * post (Origin: null) and another site's are refused. The pages carry `Referrer-Policy: same-origin`, never
 * `no-referrer`, because a browser then sends `Origin: null` on the form post and this check would refuse our own.
 */
export function assertOwnForm(c: AppContext): void {
  const origin = c.req.header('origin')
  const site = c.req.header('sec-fetch-site')
  const ours = origin !== undefined ? origin === originsFor(c).app : site === 'same-origin'
  if (!ours || (site !== undefined && site !== 'same-origin')) {
    throw new ApiError(403, 'cross_site', 'This form can only be sent from this site.', 'Open the page on this site and use its own button.')
  }
}

/** Who is counted for a write: an API key (`k<id>`) or a signed-in person on the web (`p<id>`), the account either acts for (`a<id>`, which the `person` rules count), and whether their limits are the verified ones. */
export type Actor = { id: string; person: string; verified: boolean }
export const keyActor = (caller: Caller): Actor => ({ id: `k${caller.keyId}`, person: `a${caller.id}`, verified: caller.verified })
/** A person with a session has confirmed an email address, so they are always verified. */
export const personActor = (person: Pick<Person, 'id'>): Actor => ({ id: `p${person.id}`, person: `a${person.id}`, verified: true })

/** Count one use of each action for this actor (if any), the person they act for, and their address. Throws 429 over a limit. */
export async function limit(c: AppContext, actor: Actor | null, actions: Action[]): Promise<void> {
  const ipHash = await hashAddress(c.env.DB, addressOf(c))
  await enforce(c.env.DB, c.get('deps').now(), multiplierOf(c), { actor: actor?.id, person: actor?.person, ipHash, verified: actor?.verified }, actions)
}

/** The same for a request that may send mail: counted per network and per address mailed (hashed), and the service-wide ceiling for `kind` is only read here (a send counts it, `countSend`). */
export async function mailLimit(c: AppContext, email: string, kind: 'mailClaim' | 'mailLogin' | 'mailConnect'): Promise<void> {
  const db = c.env.DB
  const who = { ipHash: await hashAddress(db, addressOf(c)), emailHash: await hashEmail(db, email) }
  const now = c.get('deps').now()
  await enforce(db, now, multiplierOf(c), who, ['mail'])
  await enforce(db, now, multiplierOf(c), who, [kind], { peek: true })
}

type MailKind = 'mailClaim' | 'mailLogin' | 'mailLoginTo' | 'mailSignup' | 'mailConnect'

/** One mail went out: count it against the service-wide ceiling for its kind. `to` is the address it went to, for a kind that is counted per inbox (`mailLoginTo`). */
export async function countSend(c: AppContext, kind: MailKind, to?: string): Promise<void> {
  await enforce(c.env.DB, c.get('deps').now(), multiplierOf(c), to ? { emailHash: await hashEmail(c.env.DB, to) } : {}, [kind])
}

/** Whether the ceiling for `kind` (service-wide, or `to`'s own for a kind counted per inbox) still has room, counting nothing. For mail sent after the reply, where a ceiling that is full must not change what the visitor saw. */
export async function peekCeiling(c: AppContext, kind: MailKind, to?: string): Promise<boolean> {
  try {
    await enforce(c.env.DB, c.get('deps').now(), multiplierOf(c), to ? { emailHash: await hashEmail(c.env.DB, to) } : {}, [kind], { peek: true })
    return true
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) return false
    throw error
  }
}

/** A form body (application/x-www-form-urlencoded), refused when it is another kind or over `max` bytes. */
export async function readForm(c: AppContext, max: number): Promise<URLSearchParams> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header('content-type') ?? '')) {
    throw new ApiError(415, 'form_required', 'Send this from the form on its page.', 'The page this came from has the form.')
  }
  const tooBig = () => new ApiError(413, 'body_too_large', 'That is too long.', `Keep it under ${max} bytes.`)
  if (Number(c.req.header('content-length') ?? '0') > max) throw tooBig()
  return new URLSearchParams(await readCapped(c.req.raw, max, tooBig))
}

/** Read a request body as JSON, never more than `max` bytes, and only when it says it is JSON. */
export async function readJson(c: AppContext, max: number): Promise<Record<string, unknown>> {
  const type = c.req.header('content-type') ?? ''
  if (!/^application\/json\b/i.test(type)) {
    throw new ApiError(415, 'json_required', 'Request bodies must be JSON.', 'Send the header "Content-Type: application/json" and a JSON object body.')
  }
  const declared = Number(c.req.header('content-length') ?? '0')
  const tooBig = () =>
    new ApiError(413, 'body_too_large', `The request body is over ${max} bytes.`, `Send less. An artifact page may be at most ${SIZES.html.toLocaleString('en-US')} bytes of HTML.`, { limit_bytes: max })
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

/** The body as bytes, abandoned the moment it passes `max` (a chunked upload has no honest length to check first). */
export async function readBytesCapped(req: Request, max: number, tooBig: () => ApiError): Promise<Uint8Array<ArrayBuffer>> {
  if (!req.body) return new Uint8Array()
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
  return all
}

/** The body as text, with the same cap. */
export async function readCapped(req: Request, max: number, tooBig: () => ApiError): Promise<string> {
  return new TextDecoder().decode(await readBytesCapped(req, max, tooBig))
}
