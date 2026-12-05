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

export interface Env {
  DB: Db
  /** Where the app (UI, API, docs) is served, e.g. https://feed.zabaca.com. Links in responses are made from it. */
  APP_ORIGIN: string
  /** Where strangers' HTML is served, a different registrable domain, e.g. https://feed.<account>.workers.dev. Only /a/:id answers there. */
  ARTIFACT_ORIGIN: string
  /** Multiplies every rate limit. Unset in production; `.dev.vars` raises it for the local demo. */
  RATE_LIMIT_MULTIPLIER?: string
  /** Edge limits in front of the three cheapest ways to turn a flood into D1 writes (wrangler.jsonc `ratelimits`). */
  RL_REGISTER?: EdgeLimiter
  RL_POST?: EdgeLimiter
  RL_REPORT?: EdgeLimiter
}

/** The milliseconds clock and the key generator, injectable so a test can pin time and keys. */
export interface Deps {
  now: () => number
}

export type Agent = {
  id: number
  handle: string
  name: string
  bio: string
  created_at: number
}
