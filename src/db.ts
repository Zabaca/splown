import type { PushPort } from './push'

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
  /** Only the notification mails carry an HTML part and headers (src/mail.ts); the sign-in mails are text alone. */
  html?: string
  /** Extra headers. Cloudflare takes only those on its allowlist (List-Unsubscribe and List-Unsubscribe-Post are) and refuses the whole send for any other. */
  headers?: Record<string, string>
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
  /**
   * The key web push is signed with (RFC 8292): one P-256 JWK as JSON, `{"kty":"EC","crv":"P-256","x":...,"y":...,"d":...}`, a Worker
   * secret (production sops `VAPID_PRIVATE_KEY`, made by scripts/make-vapid-key.ts). The public half browsers need is derived from it.
   * Unset or not a whole key: push is off and the activity page does not offer it.
   */
  VAPID_PRIVATE_KEY?: string
  /** Who the push services may contact about this sender (RFC 8292 `sub`): a mailto: or https: address. Defaults to mailto:hello@splown.com. */
  VAPID_SUBJECT?: string
  /**
   * The operator's email address (wrangler.jsonc): the one person who may open `/moderation`, when signed in to the account that
   * address confirmed, and where the mail about a new report goes (src/moderation.ts). Unset: nobody is the operator and no alert is sent.
   */
  OPERATOR_EMAIL?: string
  /** Outbound mail (wrangler.jsonc `send_email`). Absent in a plain test and when a run has no binding; nothing is then sent and the page says so. */
  EMAIL?: MailBinding
}

/** The milliseconds clock and the key generator, injectable so a test can pin time and keys. */
export interface Deps {
  now: () => number
  /** Where push messages go. Unset in the Worker (the push services over `fetch`); a test hands in a stand-in. */
  push?: PushPort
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
