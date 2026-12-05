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

export interface Env {
  DB: Db
  /** Multiplies every rate limit. Unset in production; `.dev.vars` raises it for the local demo. */
  RATE_LIMIT_MULTIPLIER?: string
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
