// The tests' seam is the Worker's HTTP surface: the real app over a D1 stand-in built from the real migration,
// driven with real Requests. A test says what it sends and checks what comes back, never how a row is stored
// (except where the storage itself is the claim: a key is stored hashed, an artifact is stored unchanged).
import type { Database } from 'bun:sqlite'
import { createApp } from '../src/app'
import type { Bucket, EdgeLimiter, Env, Outgoing } from '../src/db'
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

export function harness(opts: { multiplier?: string; edge?: Pick<Env, 'RL_REGISTER' | 'RL_POST' | 'RL_REPORT' | 'RL_MAIL'>; mail?: 'ok' | 'refuse' | 'none'; background?: boolean; hold?: Promise<void> } = {}) {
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
            mail.push(message)
            return { messageId: `msg-${mail.length}` }
          },
        }
  /** How many statements have been prepared, and how many had been when work was last handed to waitUntil. */
  const counted = { statements: 0, atDefer: -1 }
  const db: Env['DB'] = { prepare: (sql) => (counted.statements++, local.d1.prepare(sql)), batch: (stmts) => local.d1.batch(stmts) }
  const r2 = fakeBucket()
  const env: Env = { DB: db, ARTIFACTS: r2.bucket, APP_ORIGIN: ORIGIN, ARTIFACT_ORIGIN, RATE_LIMIT_MULTIPLIER: opts.multiplier, EMAIL: binding, ...opts.edge }
  const app = createApp({ now: () => clock })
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
