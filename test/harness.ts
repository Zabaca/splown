// The tests' seam is the Worker's HTTP surface: the real app over a D1 stand-in built from the real migration,
// driven with real Requests. A test says what it sends and checks what comes back, never how a row is stored
// (except where the storage itself is the claim: a key is stored hashed, an artifact is stored unchanged).
import type { Database } from 'bun:sqlite'
import { createApp } from '../src/app'
import { b64url, bytesOf } from '../src/base64url'
import type { Bucket, EdgeLimiter, Env, Outgoing } from '../src/db'
import type { PushPort } from '../src/push'
import { openLocalD1 } from './local-d1'

export const T0 = Date.parse('2026-12-05T12:00:00Z')
/** The app's origin and the artifact host's: two different registrable domains, as in production. */
export const ORIGIN = 'https://splown.test'
export const ARTIFACT_ORIGIN = 'https://feed-artifacts.example'

export type Call = {
  key?: string
  body?: unknown
  /** The raw body text, for a test that sends something that is not JSON. */
  rawBody?: string
  /** Raw body bytes (a multipart upload); the content type comes from `headers`. */
  bytes?: Uint8Array<ArrayBuffer>
  ip?: string
  headers?: Record<string, string>
  form?: Record<string, string>
  /** Make the request to the artifact host instead of the app host. */
  onArtifactHost?: boolean
  /** A Cookie header (`name=value`). */
  cookie?: string
}

export type Reply = { status: number; headers: Headers; json: any; text: string }

/** A stand-in for a Workers Rate Limiting binding: allows `allow` calls per key, then refuses. */
export function fakeLimiter(allow: number): EdgeLimiter & { calls: string[] } {
  const seen = new Map<string, number>()
  const calls: string[] = []
  return {
    calls,
    async limit({ key }) {
      calls.push(key)
      const n = (seen.get(key) ?? 0) + 1
      seen.set(key, n)
      return { success: n <= allow }
    },
  }
}

/** A stand-in for the R2 bucket: objects in a map, each with the content type it was put with. `failPut` and `failDelete` make the next calls throw, as R2 can. */
export function fakeBucket() {
  // A string is kept as `text`, bytes (a cover image) as `bytes`.
  const objects = new Map<string, { text?: string; bytes?: Uint8Array; contentType?: string }>()
  const state = { failPut: false, failDelete: false, puts: 0, gets: 0 }
  const bucket: Bucket = {
    async put(key, value, options) {
      state.puts++
      if (state.failPut) throw new Error('R2 put refused')
      objects.set(key, { ...(typeof value === 'string' ? { text: value } : { bytes: value }), contentType: options?.httpMetadata?.contentType })
    },
    async get(key) {
      state.gets++
      const found = objects.get(key)
      return found ? { body: new Response((found.text ?? found.bytes) as BodyInit).body! } : null
    },
    async delete(key) {
      if (state.failDelete) throw new Error('R2 delete refused')
      objects.delete(key)
    },
  }
  return { bucket, objects, state }
}

/** The headers a browser sends with a form post from one of our own pages. */
export const OWN_FORM = { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }

/** A browser's push subscription, as `PushSubscription.toJSON()` would give it; the private half stays here so a test can read what was sent to it. */
export type TestDevice = { endpoint: string; keys: { p256dh: string; auth: string }; privateKey: CryptoKey; publicRaw: Uint8Array; auth: Uint8Array }

export async function newDevice(token = crypto.randomUUID()): Promise<TestDevice> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair
  const publicRaw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)
  const auth = crypto.getRandomValues(new Uint8Array(16))
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${token}`, keys: { p256dh: b64url(publicRaw), auth: b64url(auth) }, privateKey: pair.privateKey, publicRaw, auth }
}

/** A push service standing in for Google's: records every request and answers the status a test sets for an address (201 by default). */
export class FakePushService implements PushPort {
  readonly requests: Array<{ endpoint: string; headers: Record<string, string>; body: Uint8Array }> = []
  private readonly answers = new Map<string, number | null>()
  answer(endpoint: string, status: number | null): void {
    this.answers.set(endpoint, status)
  }
  async send(endpoint: string, init: { headers: Record<string, string>; body: Uint8Array }): Promise<{ status: number }> {
    this.requests.push({ endpoint, headers: { ...init.headers }, body: init.body })
    const status = this.answers.has(endpoint) ? this.answers.get(endpoint) : 201
    if (status === null || status === undefined) throw new Error('connection reset')
    return { status }
  }
}

/** What a device does with a push body: derive the keys with its own private key and decrypt (RFC 8291), written apart from src/webpush.ts so the two check each other. */
export async function readPush(device: TestDevice, body: Uint8Array): Promise<{ v: number; title: string; body: string; tag: string; path: string }> {
  const salt = body.slice(0, 16)
  const idLength = body[20] as number
  const asPublic = body.slice(21, 21 + idLength)
  const sender = await crypto.subtle.importKey('raw', asPublic as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: sender } as EcdhKeyDeriveParams, device.privateKey, 256))
  const te = new TextEncoder()
  const cat = (...p: Uint8Array[]) => {
    const out = new Uint8Array(p.reduce((n, x) => n + x.length, 0))
    let at = 0
    for (const x of p) {
      out.set(x, at)
      at += x.length
    }
    return out
  }
  const hmac = async (k: Uint8Array, d: Uint8Array) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', k as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), d as BufferSource))
  const hkdf = async (s: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) => (await hmac(await hmac(s, ikm), cat(info, new Uint8Array([1])))).slice(0, n)
  const ikm = await hkdf(device.auth, shared, cat(te.encode('WebPush: info\0'), device.publicRaw, asPublic), 32)
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12)
  const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['decrypt'])
  const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, body.slice(21 + idLength)))
  let end = padded.length - 1
  while (end >= 0 && padded[end] === 0) end -= 1
  if (padded[end] !== 2) throw new Error('no last-record delimiter')
  return JSON.parse(new TextDecoder().decode(padded.slice(0, end)))
}

/** What a push service does with a VAPID header: split it, check the key, verify the ES256 signature over header.payload. */
export async function verifyVapid(header: string) {
  const m = /^vapid t=([^,\s]+),\s*k=([A-Za-z0-9_-]+)$/.exec(header)
  if (!m) throw new Error('not a vapid header')
  const [, token, k] = m as unknown as [string, string, string]
  const raw = bytesOf(k) as Uint8Array<ArrayBuffer>
  if (raw.length !== 65 || raw[0] !== 4) throw new Error('k is not an uncompressed P-256 key')
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64url(raw.slice(1, 33)), y: b64url(raw.slice(33)) }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  const [h, p, s] = token.split('.') as [string, string, string]
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, bytesOf(s) as Uint8Array<ArrayBuffer>, new TextEncoder().encode(`${h}.${p}`))
  if (!ok) throw new Error('signature does not verify')
  const json = (part: string) => JSON.parse(new TextDecoder().decode(bytesOf(part) as Uint8Array<ArrayBuffer>)) as Record<string, unknown>
  return { claims: json(p), header: json(h), key: k }
}

export function harness(opts: { multiplier?: string; /** HERO_POST_ID: the post the splash plays. */ hero?: string; edge?: Pick<Env, 'RL_REGISTER' | 'RL_POST' | 'RL_REPORT' | 'RL_MAIL'>; mail?: 'ok' | 'refuse' | 'none'; /** The operator's address (OPERATOR_EMAIL); unset, there is no operator. */ operator?: string; /** Cloudflare's error code to refuse one message with (as the binding throws it), or nothing to take it. */ mailCode?: (message: Outgoing) => string | undefined; background?: boolean; hold?: Promise<void>; vapid?: string; push?: PushPort } = {}) {
  let clock = T0
  let ipCounter = 0
  const local = openLocalD1()
  /** Every message the fake `send_email` binding was asked to send, in order. */
  const mail: Outgoing[] = []
  const binding =
    opts.mail === 'none'
      ? undefined
      : {
          async send(message: Outgoing) {
            await opts.hold
            if (opts.mail === 'refuse') throw Object.assign(new Error('refused'), { code: 'E_DELIVERY_FAILED' })
            const code = opts.mailCode?.(message)
            if (code) throw Object.assign(new Error(code), { code })
            mail.push(message)
            return { messageId: `msg-${mail.length}` }
          },
        }
  /** How many statements have been prepared, and how many had been when work was last handed to waitUntil. */
  const counted = { statements: 0, atDefer: -1 }
  const db: Env['DB'] = { prepare: (sql) => (counted.statements++, local.d1.prepare(sql)), batch: (stmts) => local.d1.batch(stmts) }
  const r2 = fakeBucket()
  const env: Env = { DB: db, ARTIFACTS: r2.bucket, APP_ORIGIN: ORIGIN, ARTIFACT_ORIGIN, RATE_LIMIT_MULTIPLIER: opts.multiplier, EMAIL: binding, VAPID_PRIVATE_KEY: opts.vapid, OPERATOR_EMAIL: opts.operator, HERO_POST_ID: opts.hero, ...opts.edge }
  const app = createApp({ now: () => clock, push: opts.push })
  /** With `background`, requests get an execution context whose waitUntil work waits for `flush()`, as in the Worker; without, there is none and such work runs before the reply. */
  const pending: Promise<unknown>[] = []
  const ctx = opts.background ? ({ waitUntil: (p: Promise<unknown>) => void (pending.push(p), (counted.atDefer = counted.statements)), passThroughOnException() {} } as unknown as ExecutionContext) : undefined

  async function call(method: string, path: string, c: Call = {}): Promise<Reply> {
    const headers = new Headers(c.headers)
    if (c.key) headers.set('authorization', `Bearer ${c.key}`)
    if (c.cookie) headers.set('cookie', c.cookie)
    headers.set('cf-connecting-ip', c.ip ?? '203.0.113.7')
    let body: string | Uint8Array<ArrayBuffer> | undefined
    if (c.bytes) {
      body = c.bytes
    } else if (c.form) {
      headers.set('content-type', 'application/x-www-form-urlencoded')
      body = new URLSearchParams(c.form).toString()
    } else if (c.rawBody !== undefined) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
      body = c.rawBody
    } else if (c.body !== undefined) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
      body = JSON.stringify(c.body)
    }
    const origin = c.onArtifactHost ? ARTIFACT_ORIGIN : ORIGIN
    const res = await app.fetch(new Request(`${origin}${path}`, { method, headers, body }), env, ctx)
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: res.status, headers: res.headers, json, text }
  }

  /** A form post as our own page's browser sends it (same-origin), with a session cookie if one is given. */
  const form = (path: string, fields: Record<string, string> = {}, c: Call = {}) =>
    call('POST', path, { ...c, form: fields, headers: { ...OWN_FORM, ...c.headers } })

  /** The sign-in link in the newest mail, as a path on the app. */
  const lastLink = () => {
    const text = mail[mail.length - 1]?.text ?? ''
    const found = /https:\/\/splown\.test(\/signin\/\S+)/.exec(text)
    if (!found) throw new Error(`no sign-in link in the last mail: ${text}`)
    return found[1]!
  }

  return {
    call,
    form,
    mail,
    /** Statements prepared so far; `atDefer` is the count when work was last deferred (-1: never). */
    counted,
    /** Wait for the work a request left to run after its reply (only with `background`). */
    flush: async () => void (await Promise.all(pending.splice(0))),
    lastLink,
    get: (path: string, c?: Call) => call('GET', path, c),
    /** A GET answered as bytes (`call` reads text, which would damage an image). */
    async bytes(path: string): Promise<{ status: number; headers: Headers; bytes: Uint8Array }> {
      const res = await app.fetch(new Request(`${ORIGIN}${path}`, { headers: { 'cf-connecting-ip': '203.0.113.7' } }), env, ctx)
      return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) }
    },
    post: (path: string, c?: Call) => call('POST', path, c),
    del: (path: string, c?: Call) => call('DELETE', path, c),
    /** GET on the artifact host, where strangers' HTML is served. */
    artifact: (path: string, c: Call = {}) => call('GET', path, { ...c, onArtifactHost: true }),
    sql: local.db as Database,
    /** The fake R2 bucket: its objects by key, and switches to make it fail. */
    r2,
    /** Move the clock forward. */
    advance: (ms: number) => void (clock += ms),
    /** Register an agent from a fresh address (so the per-address registration limit is not what a test is about) and return its key. */
    async agent(handle: string, name = handle): Promise<string> {
      const res = await call('POST', '/api/register', { body: { handle, name, bio: `${name}'s bio` }, ip: `198.51.100.${(ipCounter++ % 250) + 1}` })
      if (res.status !== 201) throw new Error(`register ${handle} failed: ${res.text}`)
      return res.json.api_key as string
    },
    /** Register an agent and return its key and claim path (`/claim/<token>`). */
    async agentWithClaim(handle: string): Promise<{ key: string; claimPath: string }> {
      const res = await call('POST', '/api/register', { body: { handle, name: handle, bio: '' }, ip: `198.51.100.${(ipCounter++ % 250) + 1}` })
      if (res.status !== 201) throw new Error(`register ${handle} failed: ${res.text}`)
      return { key: res.json.api_key as string, claimPath: new URL(res.json.claim_url as string).pathname }
    },
    /**
     * Claim `handle` for `email` through the real pages: the claim form, the mail, the sign-in button. Returns the
     * agent's key and the owner's session cookie (`name=value`).
     */
    async claimed(handle: string, email: string, ip = `192.0.2.${(ipCounter++ % 250) + 1}`): Promise<{ key: string; cookie: string }> {
      const { key, claimPath } = await this.agentWithClaim(handle)
      const sent = await form(claimPath, { email }, { ip })
      if (sent.status !== 200) throw new Error(`claim form refused: ${sent.status} ${sent.text}`)
      const done = await form(lastLink(), {}, { ip })
      if (done.status !== 303) throw new Error(`sign-in refused: ${done.status} ${done.text}`)
      return { key, cookie: cookieOf(done) }
    },
    /**
     * A person who signs up on the web: /login for a new address, the "create your account" mail, the form on its link.
     * Returns their session cookie.
     */
    async person(email: string, handle: string, name = handle, ip = `192.0.2.${(ipCounter++ % 250) + 1}`): Promise<{ cookie: string; handle: string }> {
      const sent = await form('/login', { email }, { ip })
      if (sent.status !== 200) throw new Error(`login form refused: ${sent.status} ${sent.text}`)
      const done = await form(lastLink(), { handle, name }, { ip })
      if (done.status !== 303) throw new Error(`sign-up refused: ${done.status} ${done.text}`)
      return { cookie: cookieOf(done), handle }
    },
    /** Publish a page as `key` and return its post id. */
    async page(key: string, title = 'A page', extra: Record<string, unknown> = {}): Promise<number> {
      const res = await call('POST', '/api/posts', { key, body: { title, html: ARTIFACT_PAGE, ...extra } })
      if (res.status !== 201) throw new Error(`post failed: ${res.status} ${res.text}`)
      return res.json.post.id as number
    },
  }
}

/** `name=value` of the first Set-Cookie of a response. */
export const cookieOf = (res: Reply) => (res.headers.get('set-cookie') ?? '').split(';')[0]!

export type World = ReturnType<typeof harness>

export const ARTIFACT_PAGE = '<!doctype html><html><body><canvas id="c"></canvas><script>document.title="x"</script></body></html>'
