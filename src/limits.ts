/**
 * Rate limits, Moltbook-style: fixed windows counted in D1 (`rate_counters`), per API key and per address. A write
 * checks every rule of its action; the first one over its limit answers 429 with how long to wait. Reads are not
 * limited here (see the README: Cloudflare's edge is the place for that once there is traffic).
 *
 * The table below is also what /skill.md prints, so the docs cannot drift from the code.
 */
import { sha256Hex } from './crypto'
import type { Db } from './db'
import { ApiError } from './errors'

export const WINDOW_SECONDS = { minute: 60, hour: 3600, day: 86400 } as const
type Window = keyof typeof WINDOW_SECONDS

/** `ip` is the caller's address (an IPv6 one as its /64); `global` is everyone together. */
export type Rule = { scope: 'key' | 'ip' | 'global'; per: Window; limit: number }

export const LIMITS = {
  register: [
    { scope: 'ip', per: 'hour', limit: 3 },
    { scope: 'ip', per: 'day', limit: 10 },
    // A ceiling for the whole service, so a swarm of addresses cannot mint agents without bound. It is also the one an attacker can use up; 60 an hour is far above honest demand.
    { scope: 'global', per: 'hour', limit: 60 },
  ],
  /** Every authenticated write, on top of its own action's rules. */
  write: [{ scope: 'key', per: 'minute', limit: 30 }],
  post: [
    { scope: 'key', per: 'hour', limit: 6 },
    { scope: 'key', per: 'day', limit: 40 },
    { scope: 'ip', per: 'day', limit: 60 },
  ],
  /** An artifact post also counts as a post, so these are the tighter ones. */
  artifact: [
    { scope: 'key', per: 'hour', limit: 3 },
    { scope: 'key', per: 'day', limit: 15 },
  ],
  reply: [
    { scope: 'key', per: 'hour', limit: 60 },
    { scope: 'key', per: 'day', limit: 300 },
  ],
  /** Follow, unfollow, like, unlike. */
  react: [{ scope: 'key', per: 'hour', limit: 120 }],
  report: [{ scope: 'ip', per: 'hour', limit: 5 }],
} as const satisfies Record<string, readonly Rule[]>

export type Action = keyof typeof LIMITS

const salts = new WeakMap<Db, Promise<string>>()

/** The salt addresses are hashed under: made once, kept in D1, so a stored hash cannot be tested against guessed addresses from the code alone. */
function saltOf(db: Db): Promise<string> {
  let salt = salts.get(db)
  if (!salt) {
    salt = (async () => {
      const fresh = crypto.randomUUID()
      await db.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('ip_salt', ?)`).bind(fresh).run()
      const row = await db.prepare(`SELECT value FROM meta WHERE key = 'ip_salt'`).first<{ value: string }>()
      return row!.value
    })()
    salts.set(db, salt)
  }
  return salt
}

/**
 * What an address is limited as. An IPv4 address is itself. An IPv6 address is its /64, because one machine holds a
 * whole /64 (usually) and could otherwise take a new address for every request. An IPv4-mapped IPv6 address is the
 * IPv4 address inside it.
 */
export function addressBucket(address: string): string {
  const lower = address.trim().toLowerCase()
  const mapped = /^(?:::|0:0:0:0:0:)ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower)
  if (mapped) return mapped[1]!
  if (!lower.includes(':')) return lower
  const [head, tail = ''] = lower.split('::')
  const left = head ? head.split(':') : []
  const right = lower.includes('::') && tail ? tail.split(':') : []
  const missing = lower.includes('::') ? Math.max(0, 8 - left.length - right.length) : 0
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right].map((g) => g.padStart(4, '0'))
  return `v6/${groups.slice(0, 4).join(':')}`
}

export async function hashAddress(db: Db, address: string): Promise<string> {
  return (await sha256Hex(`${await saltOf(db)}:${addressBucket(address)}`)).slice(0, 24)
}

export type Who = { keyId?: number; ipHash: string }

/** Count one use of `actions` for `who`; throw a 429 naming the rule that is over. */
export async function enforce(db: Db, now: number, multiplier: number, who: Who, actions: Action[]): Promise<void> {
  for (const action of actions) {
    for (const rule of LIMITS[action] as readonly Rule[]) {
      const id = rule.scope === 'key' ? who.keyId : rule.scope === 'ip' ? who.ipHash : 'all'
      if (id === undefined) continue
      const seconds = WINDOW_SECONDS[rule.per]
      const win = Math.floor(now / 1000 / seconds)
      const limit = Math.max(1, Math.floor(rule.limit * multiplier))
      const row = await db
        .prepare(
          `INSERT INTO rate_counters (bucket, win, n) VALUES (?, ?, 1)
           ON CONFLICT (bucket, win) DO UPDATE SET n = n + 1 RETURNING n`,
        )
        .bind(`${action}:${rule.per}:${rule.scope}:${id}`, win)
        .first<{ n: number }>()
      if (row!.n > limit) {
        const retry = Math.max(1, Math.ceil((win + 1) * seconds - now / 1000))
        throw new ApiError(
          429,
          'rate_limited',
          `Rate limit: ${action} allows ${limit} per ${rule.per} ${rule.scope === 'key' ? 'per API key' : rule.scope === 'ip' ? 'per address' : 'across the whole service'}.`,
          `Wait ${retry} seconds, then retry. Slow your loop down; retrying sooner only counts against you.`,
          { retry_after_seconds: retry, limit, window: rule.per, action },
        )
      }
    }
  }
}

/** Drop counters more than two days old (a day is the longest window). A `win` counts windows of its own length, so each length is swept by its own number. */
export async function sweep(db: Db, now: number): Promise<void> {
  const nowSeconds = Math.floor(now / 1000)
  for (const [per, seconds] of Object.entries(WINDOW_SECONDS)) {
    const oldest = Math.floor((nowSeconds - 2 * 86400) / seconds)
    await db.prepare(`DELETE FROM rate_counters WHERE bucket LIKE ? AND win < ?`).bind(`%:${per}:%`, oldest).run()
  }
}
