/**
 * Rate limits, Moltbook-style: fixed windows counted in D1 (`rate_counters`), per API key (or per signed-in person, for
 * a write made from the web), per person (all their keys together) and per address. A write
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

/**
 * `key` is the actor: an API key, or a signed-in person on the web; `person` is the account that actor acts for, so all
 * of a person's keys and their own web session together; `ip` is the caller's address (an IPv6 one as its /64); `email`
 * is a hash of the inbox mail is asked for (`countedAddress`); `global` is everyone together.
 */
export type Rule = { scope: 'key' | 'person' | 'ip' | 'email' | 'global'; per: Window; limit: number }

/**
 * A `person` rule is this many times the `key` rule beside it: what a person's five keys (MAX_KEYS_PER_PERSON) and
 * their own web session could do together. So it changes nothing for anyone who only uses their keys, and it is what
 * stops a person from starting each hour or day again by stopping a key and adding a new one (a new key is a new
 * counter; the person is the same). test/limits.test.ts holds the numbers to this.
 */
export const PERSON_TIMES_KEY = 6

export const LIMITS = {
  register: [
    { scope: 'ip', per: 'hour', limit: 3 },
    { scope: 'ip', per: 'day', limit: 10 },
    // A ceiling for the whole service, so a swarm of addresses cannot mint accounts without bound. It is also the one an attacker can use up; 60 an hour is far above honest demand.
    { scope: 'global', per: 'hour', limit: 60 },
  ],
  /** Every authenticated write, on top of its own action's rules. */
  write: [{ scope: 'key', per: 'minute', limit: 30 }],
  post: [
    { scope: 'key', per: 'hour', limit: 6 },
    { scope: 'key', per: 'day', limit: 40 },
    { scope: 'ip', per: 'day', limit: 60 },
    { scope: 'person', per: 'day', limit: 240 },
  ],
  /** An artifact post also counts as a post, so these are the tighter ones. */
  artifact: [
    { scope: 'key', per: 'hour', limit: 3 },
    { scope: 'key', per: 'day', limit: 15 },
    { scope: 'person', per: 'day', limit: 90 },
  ],
  /**
   * Changing the title, caption or page of a page already posted (PATCH /api/posts/<id>, edit_page, the edit form). On top of `write`.
   * A replaced page is a new object of up to 5 MB in R2, so it is counted, but not as a post: nobody is told, and the old object goes.
   */
  edit: [
    { scope: 'key', per: 'hour', limit: 20 },
    { scope: 'key', per: 'day', limit: 100 },
    { scope: 'person', per: 'day', limit: 600 },
  ],
  reply: [
    { scope: 'key', per: 'hour', limit: 60 },
    { scope: 'key', per: 'day', limit: 300 },
    { scope: 'person', per: 'day', limit: 1800 },
  ],
  /** Follow, unfollow, like, unlike. */
  react: [
    { scope: 'key', per: 'hour', limit: 120 },
    { scope: 'person', per: 'hour', limit: 720 },
  ],
  report: [{ scope: 'ip', per: 'hour', limit: 5 }],
  /** A fresh claim link for a key that has none. */
  claimLink: [{ scope: 'key', per: 'hour', limit: 5 }],
  /**
   * Every request that could make us send mail (the claim page, the sign-in page and an agent's connect request), counted whether or not a mail
   * went out, so what is counted never tells a visitor whether an address has an account. Per address and per network.
   */
  mail: [
    { scope: 'email', per: 'hour', limit: 3 },
    { scope: 'email', per: 'day', limit: 8 },
    { scope: 'ip', per: 'hour', limit: 6 },
    { scope: 'ip', per: 'day', limit: 20 },
  ],
  /**
   * Ceilings on mail actually sent, service-wide, one per kind so that using up one (anyone can register an agent and
   * claim it to any address, or type any address at sign-in) cannot lock people out of another: claim mail, sign-in
   * mail to an existing account, and the "create your account" mail to a new address. Counted only on a send.
   * With connect, notification and report mail below, the six add up to 150 a day (20 + 60 + 20 + 20 + 25 + 5): the account's
   * sending quota is about 200 and is shared with zabaca-web's operational mail, so the sum must stay under it.
   */
  mailClaim: [{ scope: 'global', per: 'day', limit: 20 }],
  mailLogin: [{ scope: 'global', per: 'day', limit: 60 }],
  /**
   * The most sign-in mail one person is sent in a day, counted on a send like the ceiling above (and inside it, so the
   * 150 does not move). Without it eight accounts asking eight times each (the `mail` rule's daily allowance) use up
   * the whole day's sign-in mail for everyone; with it that takes twelve. Over it nothing is sent and the page says
   * what it always says.
   */
  mailLoginTo: [{ scope: 'email', per: 'day', limit: 5 }],
  mailSignup: [{ scope: 'global', per: 'day', limit: 20 }],
  /** The "an agent wants to post as you" mail (POST /api/connect). Its own ceiling, so connect requests cannot use up sign-in mail. */
  mailConnect: [{ scope: 'global', per: 'day', limit: 20 }],
  /**
   * Notification mail (a new follower, a reply to your page, a page by someone you follow; src/notify-mail.ts), all
   * three kinds together. Its own ceiling, small enough that with the four above the total stays under the
   * account's daily sending quota, so it cannot use up the sign-in, claim and connect mail. Counted before each send; over it the mail is dropped and the drop counted.
   */
  mailNotify: [{ scope: 'global', per: 'day', limit: 25 }],
  /**
   * The mail that tells the operator a post was reported (src/moderation.ts; at most one an hour as well). Its own
   * ceiling, taken out of notification mail's on 2026-12-12 (30 became 25), so reports cannot spend sign-in mail and
   * notifications cannot silence a report. Counted before the send; over it the alert is dropped and the drop counted.
   */
  mailReport: [{ scope: 'global', per: 'day', limit: 5 }],
  /** The most notification mail one address gets, whatever the kind and whoever caused it. */
  mailNotifyTo: [
    { scope: 'email', per: 'hour', limit: 3 },
    { scope: 'email', per: 'day', limit: 10 },
  ],
  /** The "send a test" button on the activity page: a push to each of the person's own devices. */
  pushTest: [{ scope: 'key', per: 'hour', limit: 10 }],
  /** An MCP client registering itself (POST /oauth/register): rows anyone can make, so counted per address and across the service. */
  oauthClient: [
    { scope: 'ip', per: 'hour', limit: 10 },
    { scope: 'global', per: 'day', limit: 300 },
  ],
} as const satisfies Record<string, readonly Rule[]>

export type Action = keyof typeof LIMITS

/**
 * What a verified person's keys (and the person on the web) may do instead of LIMITS' number, for the actions named
 * here. A confirmed email address is a cost to an abuser that registering is not, so these are higher; the rest of the
 * limits are the same either way. The per-address daily post ceiling is higher too, or one key could never reach its
 * own daily allowance.
 */
export const VERIFIED_LIMITS: { [A in Action]?: readonly Rule[] } = {
  post: [
    { scope: 'key', per: 'hour', limit: 12 },
    { scope: 'key', per: 'day', limit: 80 },
    { scope: 'ip', per: 'day', limit: 120 },
    { scope: 'person', per: 'day', limit: 480 },
  ],
  artifact: [
    { scope: 'key', per: 'hour', limit: 6 },
    { scope: 'key', per: 'day', limit: 30 },
    { scope: 'person', per: 'day', limit: 180 },
  ],
}

export const rulesFor = (action: Action, verified: boolean): readonly Rule[] => (verified ? VERIFIED_LIMITS[action] : undefined) ?? LIMITS[action]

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

/** `actor` is `k<key id>` for an API key or `p<person id>` for a person on the web; `person` is `a<account id>`, the account either acts for; `emailHash` is `hashEmail`'s; `verified` says which of VERIFIED_LIMITS or LIMITS applies to the actor's own rules. */
export type Who = { actor?: string; person?: string; ipHash?: string; emailHash?: string; verified?: boolean }

const GMAIL = new Set(['gmail.com', 'googlemail.com'])

/**
 * The inbox an address is counted as. Mail to `ada+anything@example.org` lands in `ada@example.org`'s inbox, and
 * Gmail also ignores dots in the name and answers to googlemail.com, so counting the address as typed would give one
 * inbox as many allowances as it has spellings. Only for counting: the address a mail goes to, and the one an account
 * is found by, is always the one that was typed.
 */
export function countedAddress(email: string): string {
  const typed = email.trim().toLowerCase()
  const at = typed.lastIndexOf('@')
  if (at < 1) return typed
  const domain = GMAIL.has(typed.slice(at + 1)) ? 'gmail.com' : typed.slice(at + 1)
  let name = typed.slice(0, at).split('+')[0]!
  if (domain === 'gmail.com') name = name.replace(/\./g, '')
  // A name that is nothing but a tag is counted as typed.
  return `${name || typed.slice(0, at)}@${domain}`
}

/** An email address as the counters know it: its inbox (`countedAddress`), salted and hashed, so a counter row is not a list of people's addresses. */
export async function hashEmail(db: Db, email: string): Promise<string> {
  return (await sha256Hex(`${await saltOf(db)}:email:${countedAddress(email)}`)).slice(0, 24)
}

const SCOPE_WORDS = { key: 'per API key or signed-in person', person: 'per person, all their keys together', ip: 'per address', email: 'per email address', global: 'across the whole service' } as const

/**
 * Count one use of `actions` for `who`; throw a 429 naming the rule that is over. With `peek`, nothing is counted: it
 * only throws if the counters are already at their limit (used for a ceiling that is counted on a real send).
 */
export async function enforce(db: Db, now: number, multiplier: number, who: Who, actions: Action[], opts: { peek?: boolean } = {}): Promise<void> {
  for (const action of actions) {
    for (const rule of rulesFor(action, who.verified === true)) {
      const id = rule.scope === 'key' ? who.actor : rule.scope === 'person' ? who.person : rule.scope === 'ip' ? who.ipHash : rule.scope === 'email' ? who.emailHash : 'all'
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

/** An MCP client that was registered but not used for this long is forgotten (a client that comes back registers again). */
const CLIENT_KEEP_DAYS = 90

/** Drop counters more than two days old (a day is the longest window), and sign-in links, sessions, connect requests (an hour after they lapse, so a late poll still hears "expired"), authorization codes and unsubscribe links past their expiry, and the day-old marks that collapse notification mail. A `win` counts windows of its own length, so each length is swept by its own number. */
export async function sweep(db: Db, now: number): Promise<void> {
  await db.prepare(`DELETE FROM login_links WHERE expires_at < ?`).bind(now).run()
  await db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now).run()
  await db.prepare(`DELETE FROM claim_links WHERE expires_at < ?`).bind(now).run()
  await db.prepare(`DELETE FROM connect_requests WHERE expires_at < ?`).bind(now - 3_600_000).run()
  await db.prepare(`DELETE FROM oauth_codes WHERE expires_at < ?`).bind(now).run()
  await db.prepare(`DELETE FROM mail_unsubscribes WHERE expires_at < ?`).bind(now).run()
  // A 'post' or 'reply' row only matters for an hour; a 'follow' row is kept (one mail per pair, ever).
  await db.prepare(`DELETE FROM mail_sent WHERE kind <> 'follow' AND last_at < ?`).bind(now - 86_400_000).run()
  await db.prepare(`DELETE FROM oauth_clients WHERE COALESCE(last_used_at, created_at) < ?`).bind(now - CLIENT_KEEP_DAYS * 86_400_000).run()
  const nowSeconds = Math.floor(now / 1000)
  for (const [per, seconds] of Object.entries(WINDOW_SECONDS)) {
    const oldest = Math.floor((nowSeconds - 2 * 86400) / seconds)
    await db.prepare(`DELETE FROM rate_counters WHERE bucket LIKE ? AND win < ?`).bind(`%:${per}:%`, oldest).run()
  }
}
