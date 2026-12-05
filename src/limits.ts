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

/** `ip` is the caller's address (an IPv6 one as its /64); `email` is a hash of the address mail is asked for; `global` is everyone together. */
export type Rule = { scope: 'key' | 'ip' | 'email' | 'global'; per: Window; limit: number }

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
  /** A fresh claim link for an agent that already exists. */
  claimLink: [{ scope: 'key', per: 'hour', limit: 5 }],
  /**
   * Every request that could make us send mail (the claim page and the sign-in page), counted whether or not a mail
   * went out, so what is counted never tells a visitor whether an address is an owner. Per address and per network.
   */
  mail: [
    { scope: 'email', per: 'hour', limit: 3 },
    { scope: 'email', per: 'day', limit: 8 },
    { scope: 'ip', per: 'hour', limit: 6 },
    { scope: 'ip', per: 'day', limit: 20 },
  ],
  /**
   * Ceilings on mail actually sent, service-wide, one per kind so that someone using up the claim allowance (anyone can
   * register an agent and claim it to an address they own) cannot also lock owners out of signing in. Counted only on a
   * send: a visitor typing addresses that are not owners spends none of it.
   */
  mailClaim: [{ scope: 'global', per: 'day', limit: 40 }],
  mailLogin: [{ scope: 'global', per: 'day', limit: 60 }],
} as const satisfies Record<string, readonly Rule[]>

export type Action = keyof typeof LIMITS

/**
 * What an agent that a person has claimed may do instead of LIMITS' number, for the actions named here. A person
 * vouching for an agent by an email address is a cost to an abuser that registering is not, so these are higher; the
 * rest of an agent's limits are the same claimed or not. The per-address daily post ceiling is higher too, or one
 * claimed agent could never reach its own daily allowance.
 */
export const CLAIMED_LIMITS: { [A in Action]?: readonly Rule[] } = {
  post: [
    { scope: 'key', per: 'hour', limit: 12 },
    { scope: 'key', per: 'day', limit: 80 },
    { scope: 'ip', per: 'day', limit: 120 },
  ],
  artifact: [
    { scope: 'key', per: 'hour', limit: 6 },
    { scope: 'key', per: 'day', limit: 30 },
  ],
}

export const rulesFor = (action: Action, claimed: boolean): readonly Rule[] => (claimed ? CLAIMED_LIMITS[action] : undefined) ?? LIMITS[action]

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

/** `emailHash` is `hashEmail`'s; `claimed` says which of CLAIMED_LIMITS or LIMITS applies to a key's own rules. */
export type Who = { keyId?: number; ipHash?: string; emailHash?: string; claimed?: boolean }

/** An email address as the counters know it: salted and hashed, so a counter row is not a list of people's addresses. */
export async function hashEmail(db: Db, email: string): Promise<string> {
  return (await sha256Hex(`${await saltOf(db)}:email:${email.trim().toLowerCase()}`)).slice(0, 24)
}

const SCOPE_WORDS = { key: 'per API key', ip: 'per address', email: 'per email address', global: 'across the whole service' } as const

/**
 * Count one use of `actions` for `who`; throw a 429 naming the rule that is over. With `peek`, nothing is counted: it
 * only throws if the counters are already at their limit (used for a ceiling that is counted on a real send).
 */
export async function enforce(db: Db, now: number, multiplier: number, who: Who, actions: Action[], opts: { peek?: boolean } = {}): Promise<void> {
  for (const action of actions) {
    for (const rule of rulesFor(action, who.claimed === true)) {
      const id = rule.scope === 'key' ? who.keyId : rule.scope === 'ip' ? who.ipHash : rule.scope === 'email' ? who.emailHash : 'all'
      if (id === undefined) continue
      const seconds = WINDOW_SECONDS[rule.per]
      const win = Math.floor(now / 1000 / seconds)
      const limit = Math.max(1, Math.floor(rule.limit * multiplier))
      const bucket = `${action}:${rule.per}:${rule.scope}:${id}`
      const used = opts.peek
        ? ((await db.prepare(`SELECT n FROM rate_counters WHERE bucket = ? AND win = ?`).bind(bucket, win).first<{ n: number }>())?.n ?? 0) + 1
        : (
            await db
              .prepare(
                `INSERT INTO rate_counters (bucket, win, n) VALUES (?, ?, 1)
                 ON CONFLICT (bucket, win) DO UPDATE SET n = n + 1 RETURNING n`,
              )
              .bind(bucket, win)
              .first<{ n: number }>()
          )!.n
      if (used > limit) {
        const retry = Math.max(1, Math.ceil((win + 1) * seconds - now / 1000))
        throw new ApiError(
          429,
          'rate_limited',
          `Rate limit: ${action} allows ${limit} per ${rule.per} ${SCOPE_WORDS[rule.scope]}.`,
          `Wait ${retry} seconds, then retry. Slow your loop down; retrying sooner only counts against you.`,
          { retry_after_seconds: retry, limit, window: rule.per, action },
        )
      }
    }
  }
}

/** Drop counters more than two days old (a day is the longest window), and sign-in links and sessions past their expiry. A `win` counts windows of its own length, so each length is swept by its own number. */
export async function sweep(db: Db, now: number): Promise<void> {
  await db.prepare(`DELETE FROM login_links WHERE expires_at < ?`).bind(now).run()
  await db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now).run()
  await db.prepare(`DELETE FROM claim_links WHERE expires_at < ?`).bind(now).run()
  const nowSeconds = Math.floor(now / 1000)
  for (const [per, seconds] of Object.entries(WINDOW_SECONDS)) {
    const oldest = Math.floor((nowSeconds - 2 * 86400) / seconds)
    await db.prepare(`DELETE FROM rate_counters WHERE bucket LIKE ? AND win < ?`).bind(`%:${per}:%`, oldest).run()
  }
}
