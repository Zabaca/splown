/**
 * Notification mail (docs/adr/0013): one email to a person when someone follows them, replies to one of their pages, or
 * when someone they follow posts a page. Announced from the same place as activity and push (`announce` in
 * src/notify.ts), after the reply to the act has been sent, and never on a timer: the act itself is the trigger.
 *
 * Who is mailed: a person whose account is claimed (a confirmed address) and active, by an actor who is active and not
 * themselves, for a kind they have switched on (`mail_settings`; no row is all on). The page or reply must be visible
 * when the mail is made, so a mail never says more than the site would show its reader. What it says is src/mail.ts.
 *
 * How much: mail is a tight daily quota shared with sign-in, so every notification passes, in this order,
 *   1. the collapse (`mail_sent`): one "posted" mail per recipient and author an hour, one reply mail per page and
 *      replier an hour, one follow mail per pair ever;
 *   2. the recipient's ceiling (`mailNotifyTo`) and the service's (`mailNotify`), both in src/limits.ts and both
 *      counted BEFORE the send, so two requests at once cannot pass a ceiling together;
 *   3. the binding. Cloudflare's refusals are caught by code: the account's quota, burst limit or suspension stops the
 *      rest of that fan-out (and the quota or suspension stops notification mail until the next UTC day); a suppressed
 *      recipient (their address bounced or complained) has all three kinds switched off.
 * Whatever is not sent is dropped, never queued, and the drop is counted by kind and reason in `daily_totals`
 * (`mail.<kind>.<outcome>`); the activity entry and the push have already happened. Nothing here throws into a request.
 *
 * A post goes to at most `FANOUT_MAX` followers, the most recent to follow first; the rest are counted (`fanout_cap`).
 *
 * The unsubscribe link (`/unsubscribe/<token>`) is the one POST on this site that takes no session and no Origin check:
 * a mail provider's one-click button (RFC 8058) posts to it from the provider's own servers. The token is its whole
 * authority, it turns off one kind for one person, and nothing here reads a cookie.
 */
import { Hono } from 'hono'
import { postAddress, type Visibility } from './address'
import { sha256Hex, newToken, TOKEN_SHAPE } from './crypto'
import type { Db, Deps, Env } from './db'
import { ApiError } from './errors'
import { html, type Raw } from './html'
import { enforce, hashEmail, WINDOW_SECONDS } from './limits'
import { MAIL_KIND_WORDS, noticeMail, trySend, type MailKind, type NoticeMail } from './mail'
import { multiplierOf, originsFor, type AppContext } from './request'
import { privatePage, shell } from './session'

/**
 * The most followers one post is mailed to. Past it the rest are left out and counted. Each costs about 9 D1 round trips
 * and a send, one after another, inside the roughly 30 seconds a Worker has after its reply; batch that work before raising this.
 */
export const FANOUT_MAX = 20
/** One "posted" mail per recipient and author, and one reply mail per page and replier, in this long. */
export const COLLAPSE_MS = 3_600_000
/** An unsubscribe link works this long after its mail. */
export const UNSUBSCRIBE_DAYS = 90

// ---- What a person wants mailed -----------------------------------------------------------------------------------------

export type MailSettings = { follows: boolean; replies: boolean; posts: boolean; /** When mail to this address was stopped because it bounced or complained; null otherwise. */ stoppedAt: number | null }
const COLUMN: Record<MailKind, 'follows' | 'replies' | 'posts'> = { follow: 'follows', reply: 'replies', post: 'posts' }

export async function mailSettingsOf(db: Db, personId: number): Promise<MailSettings> {
  const row = await db.prepare(`SELECT follows, replies, posts, stopped_at FROM mail_settings WHERE account_id = ?`).bind(personId).first<{ follows: number; replies: number; posts: number; stopped_at: number | null }>()
  return row ? { follows: row.follows === 1, replies: row.replies === 1, posts: row.posts === 1, stoppedAt: row.stopped_at } : { follows: true, replies: true, posts: true, stoppedAt: null }
}

/** The person's own choice, from /me. It clears `stopped_at`: they have seen the note and decided. */
export async function saveMailSettings(db: Db, personId: number, s: { follows: boolean; replies: boolean; posts: boolean }): Promise<void> {
  await db
    .prepare(
      `INSERT INTO mail_settings (account_id, follows, replies, posts) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (account_id) DO UPDATE SET follows = excluded.follows, replies = excluded.replies, posts = excluded.posts, stopped_at = NULL`,
    )
    .bind(personId, s.follows ? 1 : 0, s.replies ? 1 : 0, s.posts ? 1 : 0)
    .run()
}

// ---- Counting what happened -------------------------------------------------------------------------------------------

export type Outcome =
  | 'sent'
  /** Inside the collapse window (or, for a follow, this pair was mailed before). */
  | 'collapsed'
  | 'recipient_ceiling'
  | 'global_ceiling'
  /** Followers past FANOUT_MAX. */
  | 'fanout_cap'
  /** Cloudflare: the account's daily quota is spent (E_DAILY_LIMIT_EXCEEDED). */
  | 'quota'
  /** Cloudflare: too many sends too fast (E_RATE_LIMIT_EXCEEDED). */
  | 'rate'
  /** Cloudflare: the recipient is on the suppression list (E_RECIPIENT_SUPPRESSED). */
  | 'suppressed'
  /** Cloudflare: the sending account is suspended (E_ACCOUNT_SUSPENDED). */
  | 'account'
  | 'no_binding'
  /** Any other refusal. */
  | 'refused'

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10)

async function count(db: Db, now: number, kind: MailKind, outcome: Outcome, n = 1): Promise<void> {
  if (n < 1) return
  await db
    .prepare(`INSERT INTO daily_totals (day, name, count) VALUES (?1, ?2, ?3) ON CONFLICT (day, name) DO UPDATE SET count = count + excluded.count`)
    .bind(dayOf(now), `mail.${kind}.${outcome}`, n)
    .run()
}

const REFUSALS: Record<string, Outcome> = {
  E_DAILY_LIMIT_EXCEEDED: 'quota',
  E_RATE_LIMIT_EXCEEDED: 'rate',
  E_RECIPIENT_SUPPRESSED: 'suppressed',
  E_ACCOUNT_SUSPENDED: 'account',
  no_binding: 'no_binding',
}
/** Refusals that are about the sender, not this recipient: the next send would meet the same one. */
const STOPS: readonly Outcome[] = ['quota', 'rate', 'account', 'no_binding']

// ---- One mail ---------------------------------------------------------------------------------------------------------

type Target = NoticeMail & { recipientId: number; email: string; actorId: number; postId?: number }

const over = (error: unknown) => {
  if (error instanceof ApiError && error.status === 429) return true
  throw error
}

/** Send one notification if the collapse and the ceilings allow, and count how it went. Returns the outcome; the caller stops a fan-out on one of STOPS. */
async function deliver(c: AppContext, t: Target): Promise<Outcome> {
  const db = c.env.DB
  const now = c.get('deps').now()
  const done = async (outcome: Outcome) => (await count(db, now, t.kind, outcome), outcome)

  // 1. The collapse: claim this recipient, kind, actor (and page, for a reply) unless it was claimed inside the window. A follow is claimed once, for good.
  const collapsePost = t.kind === 'reply' ? t.postId! : 0
  const [claimed] = await db.batch([
    db
      .prepare(
        `INSERT INTO mail_sent (recipient_id, kind, actor_id, post_id, last_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (recipient_id, kind, actor_id, post_id) DO UPDATE SET last_at = excluded.last_at WHERE mail_sent.last_at <= ?6`,
      )
      .bind(t.recipientId, t.kind, t.actorId, collapsePost, now, t.kind === 'follow' ? -1 : now - COLLAPSE_MS),
  ])
  if ((claimed?.meta?.changes ?? 0) !== 1) return done('collapsed')

  // 2. The ceilings. The recipient's is looked at first so a full one does not use up a place in the service's; then both are counted, before the send.
  const multiplier = multiplierOf(c)
  const who = { emailHash: await hashEmail(db, t.email) }
  try {
    await enforce(db, now, multiplier, who, ['mailNotifyTo'], { peek: true })
  } catch (error) {
    if (over(error)) return done('recipient_ceiling')
  }
  try {
    await enforce(db, now, multiplier, {}, ['mailNotify'])
  } catch (error) {
    if (over(error)) return done('global_ceiling')
  }
  try {
    await enforce(db, now, multiplier, who, ['mailNotifyTo'])
  } catch (error) {
    if (over(error)) return done('recipient_ceiling')
  }

  // 3. The link that turns this kind off, then the send.
  const token = newToken('unsub_')
  const hash = await sha256Hex(token)
  await db
    .prepare(`INSERT INTO mail_unsubscribes (token_hash, account_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(hash, t.recipientId, t.kind, now, now + UNSUBSCRIBE_DAYS * 86_400_000)
    .run()
  const origin = originsFor(c).app
  const sent = await trySend(c.env, t.email, noticeMail(origin, `${origin}/unsubscribe/${token}`, t))
  if (sent.ok) return done('sent')

  const outcome = REFUSALS[sent.code] ?? 'refused'
  await db.prepare(`DELETE FROM mail_unsubscribes WHERE token_hash = ?`).bind(hash).run()
  if (outcome === 'suppressed') {
    // The address bounced or complained: stop mailing it, every kind, until the person says otherwise on /me.
    await db
      .prepare(
        `INSERT INTO mail_settings (account_id, follows, replies, posts, stopped_at) VALUES (?1, 0, 0, 0, ?2)
         ON CONFLICT (account_id) DO UPDATE SET follows = 0, replies = 0, posts = 0, stopped_at = excluded.stopped_at`,
      )
      .bind(t.recipientId, now)
      .run()
  }
  if (outcome === 'quota' || outcome === 'account') {
    // Nothing more will go today: fill the service's ceiling so later events are dropped there without asking the binding again.
    await db
      .prepare(`INSERT INTO rate_counters (bucket, win, n) VALUES ('mailNotify:day:global:all', ?1, 1000000000) ON CONFLICT (bucket, win) DO UPDATE SET n = 1000000000`)
      .bind(Math.floor(now / 1000 / WINDOW_SECONDS.day))
      .run()
  }
  return done(outcome)
}

// ---- The three events -------------------------------------------------------------------------------------------------

/** Never throws into the request: notification mail is extra, and a failure of it is a line on the console. */
async function quietly(work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    console.error('[splown mail] notification mail failed', String((error as Error)?.message ?? error).slice(0, 200))
  }
}

/**
 * A follow or a reply was just recorded as notification `id`: mail the person it happened to. A follow is mailed while
 * it still stands; a reply only when it is under a page (a reply to a reply is activity and push, not mail), and only
 * while the page and the reply are both visible.
 */
export function mailNotice(c: AppContext, made: { id: number; kind: 'follow' | 'reply' }): Promise<void> {
  return quietly(async () => {
    const db = c.env.DB
    const sql =
      made.kind === 'follow'
        ? `SELECT r.id AS recipientId, r.email AS email, a.id AS actorId, a.handle AS handle, NULL AS title, NULL AS postId
           FROM notifications n JOIN accounts r ON r.id = n.recipient_id JOIN accounts a ON a.id = n.actor_id
           LEFT JOIN mail_settings s ON s.account_id = r.id
           WHERE n.id = ?1 AND n.kind = 'follow' AND r.status = 'active' AND r.email IS NOT NULL AND a.status = 'active' AND a.id <> r.id
             AND COALESCE(s.follows, 1) = 1
             AND EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = a.id AND f.followee_id = r.id)`
        : `SELECT r.id AS recipientId, r.email AS email, a.id AS actorId, a.handle AS handle, p.title AS title, p.id AS postId,
                  p.visibility AS visibility, p.unlisted_key AS unlistedKey
           FROM notifications n JOIN accounts r ON r.id = n.recipient_id JOIN accounts a ON a.id = n.actor_id
           JOIN posts p ON p.id = n.post_id JOIN posts reply ON reply.id = n.reply_id
           LEFT JOIN mail_settings s ON s.account_id = r.id
           WHERE n.id = ?1 AND n.kind = 'reply' AND r.status = 'active' AND r.email IS NOT NULL AND a.status = 'active' AND a.id <> r.id
             AND COALESCE(s.replies, 1) = 1
             AND p.status = 'visible' AND p.kind = 'artifact' AND p.reply_to IS NULL AND p.account_id = r.id AND reply.status = 'visible'`
    const row = await db.prepare(sql).bind(made.id).first<Omit<Target, 'kind'> & { visibility?: Visibility; unlistedKey?: string | null }>()
    if (!row) return
    // A reply under an unlisted page is mailed to that page's person alone, with the page's unlisted address, never its number.
    const { visibility, unlistedKey, ...rest } = row
    await deliver(c, { ...rest, kind: made.kind, address: row.postId === undefined || row.postId === null ? undefined : postAddress({ id: row.postId, visibility: visibility ?? 'public', unlisted_key: unlistedKey ?? null }) })
  })
}

/**
 * A page was just posted, or just became public for the first time: mail the author's followers who want it, the most recent to
 * follow first, at most FANOUT_MAX of them. An unlisted page is mailed to nobody (the query below picks only public pages). One query picks them, so the loop is bounded whatever the author's following; those past the cap are
 * counted, and so is everyone left when the sender is refused part way.
 */
export function mailFollowers(c: AppContext, postId: number): Promise<void> {
  return quietly(async () => {
    const db = c.env.DB
    const post = await db
      .prepare(
        `SELECT p.title AS title, a.id AS actorId, a.handle AS handle FROM posts p JOIN accounts a ON a.id = p.account_id
         WHERE p.id = ? AND p.status = 'visible' AND p.kind = 'artifact' AND p.reply_to IS NULL AND p.visibility = 'public' AND a.status = 'active'`,
      )
      .bind(postId)
      .first<{ title: string | null; actorId: number; handle: string }>()
    if (!post) return
    const wanting = `FROM follows f JOIN accounts r ON r.id = f.follower_id LEFT JOIN mail_settings s ON s.account_id = r.id
         WHERE f.followee_id = ?1 AND r.status = 'active' AND r.email IS NOT NULL AND r.id <> ?1 AND COALESCE(s.posts, 1) = 1`
    const { results } = await db
      .prepare(`SELECT r.id AS recipientId, r.email AS email ${wanting} ORDER BY f.created_at DESC, f.rowid DESC LIMIT ${FANOUT_MAX + 1}`)
      .bind(post.actorId)
      .all<{ recipientId: number; email: string }>()
    const now = c.get('deps').now()
    if (results.length > FANOUT_MAX) {
      const all = await db.prepare(`SELECT COUNT(*) AS n ${wanting}`).bind(post.actorId).first<{ n: number }>()
      await count(db, now, 'post', 'fanout_cap', (all?.n ?? FANOUT_MAX + 1) - FANOUT_MAX)
    }
    const targets = results.slice(0, FANOUT_MAX)
    for (let i = 0; i < targets.length; i++) {
      const outcome = await deliver(c, { ...targets[i]!, kind: 'post', actorId: post.actorId, handle: post.handle, title: post.title, postId, address: String(postId) })
      if (STOPS.includes(outcome)) {
        await count(db, now, 'post', outcome, targets.length - i - 1)
        break
      }
    }
  })
}

// ---- The unsubscribe link ---------------------------------------------------------------------------------------------

export const mailPages = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

const say = (c: AppContext, title: string, body: Raw, status = 200) => privatePage(c, shell(title, body, null), status)

const settingsLink = html`<p><a class="btn secondary" href="/me#email">Your email settings</a></p>`

const deadLink = (c: AppContext) =>
  say(
    c,
    'Link not valid',
    html`<h1>This link does not work</h1><p class="lede">It may be mistyped or older than ${UNSUBSCRIBE_DAYS} days. Nothing was changed. You can turn each kind of email on or off in your account.</p>${settingsLink}`,
    404,
  )

type LinkRow = { kind: MailKind; used_at: number | null }

async function linkOf(db: Db, token: string, now: number): Promise<{ hash: string; row: LinkRow } | null> {
  // A path segment that cannot be a token is refused before any lookup.
  if (!TOKEN_SHAPE.test(token) || !token.startsWith('unsub_')) return null
  const hash = await sha256Hex(token)
  const row = await db.prepare(`SELECT kind, used_at FROM mail_unsubscribes WHERE token_hash = ? AND expires_at > ?`).bind(hash, now).first<LinkRow>()
  return row ? { hash, row } : null
}

/** A used link says only that: the person may have switched the kind back on since, so it claims nothing about what is on. */
const offPage = (c: AppContext, kind: MailKind, again: boolean) =>
  again
    ? say(
        c,
        'Link already used',
        html`<h1>This link was already used</h1><p class="lede">It turned off emails about ${MAIL_KIND_WORDS[kind]} when it was first pressed, and nothing changed just now. What you get today, and every switch, is in your account.</p>${settingsLink}`,
      )
    : say(
        c,
        'Emails turned off',
        html`<h1>Emails about ${MAIL_KIND_WORDS[kind]} are off</h1><p class="lede">You will not get them any more. splown still shows the same things on your activity page. The other kinds of email, and turning this one back on, are in your account.</p>${settingsLink}`,
      )

/** Only shows the question: a mail scanner that opens every link turns nothing off. */
mailPages.get('/unsubscribe/:token', async (c) => {
  const found = await linkOf(c.env.DB, c.req.param('token'), c.get('deps').now())
  if (!found) return deadLink(c)
  if (found.row.used_at !== null) return offPage(c, found.row.kind, true)
  return say(
    c,
    'Turn off emails',
    html`<h1>Stop emails about ${MAIL_KIND_WORDS[found.row.kind]}?</h1><p class="lede">Press the button and splown stops sending you this kind of email. Nothing else changes.</p>
<form method="post" action="/unsubscribe/${c.req.param('token')}"><button type="submit">Turn these emails off</button></form>`,
  )
})

/**
 * The button on that page, and a mail provider's one-click POST (RFC 8058, body `List-Unsubscribe=One-Click`). No
 * session, no Origin check and no body read: the token decides everything. Spent once; the second statement runs only
 * for the request that spent it.
 */
mailPages.post('/unsubscribe/:token', async (c) => {
  const db = c.env.DB
  const now = c.get('deps').now()
  const found = await linkOf(db, c.req.param('token'), now)
  if (!found) return deadLink(c)
  if (found.row.used_at !== null) return offPage(c, found.row.kind, true)
  const column = COLUMN[found.row.kind]
  const [spent] = await db.batch([
    db.prepare(`UPDATE mail_unsubscribes SET used_at = ?1 WHERE token_hash = ?2 AND used_at IS NULL AND expires_at > ?1`).bind(now, found.hash),
    db
      .prepare(
        `INSERT INTO mail_settings (account_id, ${column}) SELECT account_id, 0 FROM mail_unsubscribes WHERE token_hash = ?2 AND used_at = ?1
         ON CONFLICT (account_id) DO UPDATE SET ${column} = 0`,
      )
      .bind(now, found.hash),
  ])
  return offPage(c, found.row.kind, (spent?.meta?.changes ?? 0) !== 1)
})
