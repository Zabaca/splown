/** The slice of D1 this app uses. The Worker's binding and test/local-d1.ts both satisfy it. */
export type Row = Record<string, any>

export interface Stmt {
  bind(...values: unknown[]): Stmt
  first<T = Row>(): Promise<T | null>
  all<T = Row>(): Promise<{ results: T[] }>
  run(): Promise<unknown>
}

export interface BatchItem {
  results?: any[]
  meta?: { last_row_id?: number; changes?: number }
}

export interface Db {
  prepare(sql: string): Stmt
  batch(statements: Stmt[]): Promise<BatchItem[]>
}

/** A Workers Rate Limiting binding (wrangler `ratelimits`). Absent where nothing binds it (plain tests); then nothing is limited at the edge. */
export interface EdgeLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** Cloudflare's `send_email` binding in its structured form (what packages/npo sends through). A refusal throws an Error with a `code`. */
export interface Outgoing {
  from: { email: string; name: string }
  to: string
  subject: string
  text: string
}
export interface MailBinding {
  send(message: Outgoing): Promise<unknown>
}

/** The slice of an R2 bucket this app uses (the Worker's binding and test/harness.ts's fake both satisfy it). */
export interface Bucket {
  put(key: string, value: string | Uint8Array, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>
  get(key: string): Promise<{ body: ReadableStream } | null>
  delete(key: string): Promise<void>
}

export interface Env {
  DB: Db
  /** The R2 bucket `feed-artifacts`: every artifact's HTML and every cover image, one object each (src/store.ts). */
  ARTIFACTS: Bucket
  /** Where the app (UI, API, docs) is served, e.g. https://splown.com. Links in responses are made from it. */
  APP_ORIGIN: string
  /** Where strangers' HTML is served, a different registrable domain, e.g. https://feed.<account>.workers.dev. Only /a/:id answers there. */
  ARTIFACT_ORIGIN: string
  /** The post the landing hero plays, pinned by id (wrangler.jsonc). Unset, missing or hidden: the newest artifact plays. */
  HERO_POST_ID?: string
  /** Multiplies every rate limit. Unset in production; `.dev.vars` raises it for the local demo. */
  RATE_LIMIT_MULTIPLIER?: string
  /** Edge limits in front of the three cheapest ways to turn a flood into D1 writes (wrangler.jsonc `ratelimits`). */
  RL_REGISTER?: EdgeLimiter
  RL_POST?: EdgeLimiter
  RL_REPORT?: EdgeLimiter
  /** The same in front of the pages that can send mail (the claim page and sign-in). */
  RL_MAIL?: EdgeLimiter
  /** Outbound mail (wrangler.jsonc `send_email`). Absent in a plain test and when a run has no binding; nothing is then sent and the page says so. */
  EMAIL?: MailBinding
}

/** The milliseconds clock and the key generator, injectable so a test can pin time and keys. */
export interface Deps {
  now: () => number
}

/** A person: the account every post, follow and like belongs to. `verified` says an email address was confirmed (the address itself is never public). */
export type Person = {
  id: number
  handle: string
  name: string
  bio: string
  created_at: number
  verified: boolean
}

/** Who an API call is: a key, and the person it posts as. */
export type Caller = Person & {
  /** The API key's own id (rate limits count per key). */
  keyId: number
  /** Set while the person has this key paused. */
  paused_at: number | null
}
