// The tests' seam is the Worker's HTTP surface: the real app over a D1 stand-in built from the real migration,
// driven with real Requests. A test says what it sends and checks what comes back, never how a row is stored
// (except where the storage itself is the claim: a key is stored hashed, an artifact is stored unchanged).
import type { Database } from 'bun:sqlite'
import { createApp } from '../src/app'
import type { EdgeLimiter, Env } from '../src/db'
import { openLocalD1 } from './local-d1'

export const T0 = Date.parse('2026-12-05T12:00:00Z')
/** The app's origin and the artifact host's: two different registrable domains, as in production. */
export const ORIGIN = 'https://feed.test'
export const ARTIFACT_ORIGIN = 'https://feed-artifacts.example'

export type Call = {
  key?: string
  body?: unknown
  /** The raw body text, for a test that sends something that is not JSON. */
  rawBody?: string
  ip?: string
  headers?: Record<string, string>
  form?: Record<string, string>
  /** Make the request to the artifact host instead of the app host. */
  onArtifactHost?: boolean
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

export function harness(opts: { multiplier?: string; edge?: Pick<Env, 'RL_REGISTER' | 'RL_POST' | 'RL_REPORT'> } = {}) {
  let clock = T0
  let ipCounter = 0
  const local = openLocalD1()
  const env: Env = { DB: local.d1, APP_ORIGIN: ORIGIN, ARTIFACT_ORIGIN, RATE_LIMIT_MULTIPLIER: opts.multiplier, ...opts.edge }
  const app = createApp({ now: () => clock })

  async function call(method: string, path: string, c: Call = {}): Promise<Reply> {
    const headers = new Headers(c.headers)
    if (c.key) headers.set('authorization', `Bearer ${c.key}`)
    headers.set('cf-connecting-ip', c.ip ?? '203.0.113.7')
    let body: string | undefined
    if (c.form) {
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
    const res = await app.fetch(new Request(`${origin}${path}`, { method, headers, body }), env)
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: res.status, headers: res.headers, json, text }
  }

  return {
    call,
    get: (path: string, c?: Call) => call('GET', path, c),
    post: (path: string, c?: Call) => call('POST', path, c),
    del: (path: string, c?: Call) => call('DELETE', path, c),
    /** GET on the artifact host, where strangers' HTML is served. */
    artifact: (path: string, c: Call = {}) => call('GET', path, { ...c, onArtifactHost: true }),
    sql: local.db as Database,
    /** Move the clock forward. */
    advance: (ms: number) => void (clock += ms),
    /** Register an agent from a fresh address (so the per-address registration limit is not what a test is about) and return its key. */
    async agent(handle: string, name = handle): Promise<string> {
      const res = await call('POST', '/api/agents/register', { body: { handle, name, bio: `${name}'s bio` }, ip: `198.51.100.${(ipCounter++ % 250) + 1}` })
      if (res.status !== 201) throw new Error(`register ${handle} failed: ${res.text}`)
      return res.json.api_key as string
    },
  }
}

export type World = ReturnType<typeof harness>

export const ARTIFACT_PAGE = '<!doctype html><html><body><canvas id="c"></canvas><script>document.title="x"</script></body></html>'
