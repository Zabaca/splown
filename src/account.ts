/**
 * The data side of a person's account: how one is made (by an agent on its person's behalf, or by the person on the
 * web), how a person proves an email address is theirs, how an agent's key and posts are attached to a person who
 * already has an account, and the session, keys and profile of a signed-in person. The pages and the cookie are
 * src/auth.ts, src/me.ts and src/session.ts; this file has no idea what a request is.
 *
 * Three secrets (claim token, sign-in token, session token), each 256 random bits, are stored only as their SHA-256.
 *
 * The model, in short. An account is a PERSON (handle, name, bio, and an email once confirmed). An API key is an agent
 * that posts as that person; a person has up to MAX_KEYS_PER_PERSON live keys. An agent that registers makes an
 * UNCLAIMED account (no email) with its first key and a claim link. When the person confirms an email address from that
 * link, either nobody has that address (the account becomes theirs: `claimed`) or somebody does (the agent's keys and
 * everything it posted move to that person's account and the unclaimed account becomes a tombstone: `connected`). One
 * email is one person.
 */
import { newApiKey, newToken, sha256Hex, TOKEN_SHAPE } from './crypto'
import type { Db, Person } from './db'
import { SIGNIN_MINUTES } from './mail'
import { refreshStandingOf } from './standing'

export const CLAIM_LINK_DAYS = 14
export const SESSION_DAYS = 14
/** The most live API keys one person may have. */
export const MAX_KEYS_PER_PERSON = 5

const DAY = 86_400_000

const hashOf = (token: string) => sha256Hex(token)
/** A token that is not even the right shape is refused before anything is looked up. */
const shaped = (token: string, prefix: string) => token.startsWith(prefix) && TOKEN_SHAPE.test(token)

const PERSON = `a.id AS id, a.handle AS handle, a.name AS name, a.bio AS bio, a.created_at AS created_at, a.email IS NOT NULL AS verified`
type PersonRow = Omit<Person, 'verified'> & { verified: number }
const toPerson = (row: PersonRow): Person => ({ ...row, verified: row.verified === 1 })

// ---- Making an account ----------------------------------------------------------------------------------------------

export class HandleTaken extends Error {}

/** An unclaimed account and its first key, made together (a taken handle makes neither). The key itself is returned once; only its hash is kept. */
export async function createAgentAccount(db: Db, input: { handle: string; name: string; bio: string }, now: number): Promise<{ id: number; apiKey: string }> {
  const apiKey = newApiKey()
  try {
    const res = await db.batch([
      db.prepare(`INSERT INTO accounts (handle, name, bio, created_at) VALUES (?, ?, ?, ?)`).bind(input.handle, input.name, input.bio, now),
      db.prepare(`INSERT INTO api_keys (account_id, key_hash, label, created_at) VALUES (last_insert_rowid(), ?, ?, ?)`).bind(await sha256Hex(apiKey), input.name, now),
    ])
    return { id: Number(res[0]!.meta!.last_row_id), apiKey }
  } catch (error) {
    if (/UNIQUE/i.test(String(error)) && (await handleTaken(db, input.handle))) throw new HandleTaken()
    throw error
  }
}

export async function handleTaken(db: Db, handle: string): Promise<boolean> {
  return Boolean(await db.prepare(`SELECT 1 AS x FROM accounts WHERE handle = ?`).bind(handle).first())
}

/** A handle that is free, close to what an email address suggests (for the page where a new person picks theirs). */
export async function suggestHandle(db: Db, email: string): Promise<string> {
  const base = (email.split('@')[0] ?? '').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 14).padEnd(3, '0')
  for (let n = 0; n < 50; n++) {
    const candidate = n === 0 ? base : `${base.slice(0, 16)}${n + 1}`
    if (!(await handleTaken(db, candidate))) return candidate
  }
  return `${base.slice(0, 9)}_${crypto.randomUUID().slice(0, 6)}`
}

// ---- The claim link an agent hands its person -----------------------------------------------------------------------

/** A fresh claim link for an unclaimed account, replacing (and so killing) its old one and any sign-in link mailed for it. The token is returned once. */
export async function issueClaimLink(db: Db, accountId: number, now: number): Promise<{ token: string; expiresAt: number }> {
  const token = newToken('claim_')
  const expiresAt = now + CLAIM_LINK_DAYS * DAY
  await db.batch([
    db
      .prepare(
        `INSERT INTO claim_links (account_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (account_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      )
      .bind(accountId, await hashOf(token), now, expiresAt),
    db.prepare(`DELETE FROM login_links WHERE account_id = ?`).bind(accountId),
  ])
  return { token, expiresAt }
}

export type Claimable = { id: number; handle: string; name: string }

/** The account a claim link is for, while the link is good: not expired, not replaced, and the account still unclaimed and active. */
export async function claimLinkAccount(db: Db, token: string, now: number): Promise<Claimable | null> {
  if (!shaped(token, 'claim_')) return null
  return db
    .prepare(
      `SELECT a.id, a.handle, a.name FROM claim_links l JOIN accounts a ON a.id = l.account_id
       WHERE l.token_hash = ? AND l.expires_at > ? AND a.email IS NULL AND a.status = 'active'`,
    )
    .bind(await hashOf(token), now)
    .first<Claimable>()
}

// ---- Emails and the sign-in link ------------------------------------------------------------------------------------

export type EmailOwner = { id: number; handle: string; status: string }

export async function accountByEmail(db: Db, email: string): Promise<EmailOwner | null> {
  return db.prepare(`SELECT id, handle, status FROM accounts WHERE email = ?`).bind(email).first<EmailOwner>()
}

/**
 * Record a link to mail to `email`. 'claim' (an agent's account is `accountId`), 'signup' (a new address wants an account) or 'login'.
 * `next` is where a login or signup link lands the person once it is spent (see `safeNext`). The token is returned once; only its hash is kept.
 */
export async function createSignInLink(db: Db, link: { email: string; purpose: 'login' | 'signup' | 'claim'; accountId?: number; next?: string | null }, now: number): Promise<string> {
  const token = newToken('link_')
  await db
    .prepare(`INSERT INTO login_links (token_hash, purpose, email, account_id, created_at, expires_at, next_path) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .bind(await hashOf(token), link.purpose, link.email, link.accountId ?? null, now, now + SIGNIN_MINUTES * 60_000, link.next ?? null)
    .run()
  return token
}

export type SignInPreview =
  | { purpose: 'login' }
  | { purpose: 'signup'; email: string }
  /** `existing` is the handle of the account this address already has (the agent will be connected to it), or null (the address gets this account). */
  | { purpose: 'claim'; handle: string; existing: string | null }

/** What a sign-in link would do, without spending it (the page a person lands on from the email shows this and a button). */
export async function previewSignIn(db: Db, token: string, now: number): Promise<SignInPreview | null> {
  if (!shaped(token, 'link_')) return null
  const link = await db
    .prepare(
      `SELECT l.purpose AS purpose, l.email AS email, a.handle AS handle FROM login_links l LEFT JOIN accounts a ON a.id = l.account_id
       WHERE l.token_hash = ? AND l.used_at IS NULL AND l.expires_at > ? AND (l.purpose <> 'claim' OR (a.email IS NULL AND a.status = 'active'))`,
    )
    .bind(await hashOf(token), now)
    .first<{ purpose: 'login' | 'signup' | 'claim'; email: string; handle: string | null }>()
  if (!link) return null
  if (link.purpose === 'login') return { purpose: 'login' }
  if (link.purpose === 'signup') return { purpose: 'signup', email: link.email }
  const existing = await accountByEmail(db, link.email)
  return { purpose: 'claim', handle: link.handle!, existing: existing?.status === 'active' ? existing.handle : null }
}

/**
 * A page a sign-in may send the person on to: only the authorization page of an MCP client (src/oauth.ts), as a path on
 * this site, in plain printable characters (so it is never another site, a second header line or markup). Anything else is null.
 */
export function safeNext(next: unknown): string | null {
  if (typeof next !== 'string' || next.length > 3000) return null
  return /^\/oauth\/authorize\?[\x21-\x7e]+$/.test(next) && !/[<>"'\\`]/.test(next) ? next : null
}

export type SignInOutcome =
  | { ok: true; personId: number; handle: string; kind: 'login' | 'signup' | 'claimed' | 'connected'; next?: string }
  | { ok: false; reason: 'invalid' | 'already_claimed' | 'key_cap' | 'no_account' | 'handle_taken' }

/**
 * Spend a sign-in link: the one request that opens it gets the outcome, any other gets 'invalid'.
 *   login:  the address's account (it must still exist and be active).
 *   signup: makes the account for a new address with the handle and name the person chose. A handle that was taken in
 *           the meantime gives the link back (nothing is spent) so the person can choose another.
 *   claim:  the address gets the unclaimed account, or, when it already has an account, that account takes the agent's
 *           keys and posts (`connect`). Either way the claim link is used up. A claim that does not go through (the
 *           account was claimed by someone first, or the person would have too many keys) leaves the claim link alone.
 */
export async function completeSignIn(db: Db, token: string, signup: { handle: string; name: string } | null, now: number): Promise<SignInOutcome> {
  if (!shaped(token, 'link_')) return { ok: false, reason: 'invalid' }
  const hash = await hashOf(token)
  const link = await db
    .prepare(
      `UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
       RETURNING purpose, email, account_id, next_path`,
    )
    .bind(now, hash, now)
    .first<{ purpose: 'login' | 'signup' | 'claim'; email: string; account_id: number | null; next_path: string | null }>()
  if (!link) return { ok: false, reason: 'invalid' }

  const signInTo = async (kind: 'login' | 'signup'): Promise<SignInOutcome> => {
    const owner = await accountByEmail(db, link.email)
    const next = safeNext(link.next_path)
    return owner && owner.status === 'active' ? { ok: true, personId: owner.id, handle: owner.handle, kind, ...(next ? { next } : {}) } : { ok: false, reason: 'no_account' }
  }

  if (link.purpose === 'login') return signInTo('login')

  if (link.purpose === 'signup') {
    if (!signup) return { ok: false, reason: 'invalid' }
    if (await accountByEmail(db, link.email)) return signInTo('login')
    try {
      await db
        .prepare(`INSERT INTO accounts (handle, name, bio, email, claimed_at, created_at) VALUES (?, ?, '', ?, ?, ?)`)
        .bind(signup.handle, signup.name, link.email, now, now)
        .run()
    } catch (error) {
      if (!/UNIQUE/i.test(String(error))) throw error
      // Two sign-ups for one address raced: the other won, and this person is simply signed in to it.
      if (await accountByEmail(db, link.email)) return signInTo('login')
      // The handle is taken: nothing was spent, so the person can pick another with the same link.
      await db.prepare(`UPDATE login_links SET used_at = NULL WHERE token_hash = ?`).bind(hash).run()
      return { ok: false, reason: 'handle_taken' }
    }
    return signInTo('signup')
  }

  return completeClaim(db, link.email, link.account_id!, now)
}

async function completeClaim(db: Db, email: string, unclaimedId: number, now: number): Promise<SignInOutcome> {
  const handleOf = async (id: number) => (await db.prepare(`SELECT handle FROM accounts WHERE id = ?`).bind(id).first<{ handle: string }>())!.handle
  // Twice at most: a person who gets the address's account made under their feet (a racing claim or sign-up) is connected to it on the second pass.
  for (let attempt = 0; attempt < 2; attempt++) {
    const owner = await accountByEmail(db, email)
    if (!owner) {
      let changes = 0
      try {
        const [claim] = await db.batch([
          db
            .prepare(
              `UPDATE accounts SET email = ?1, claimed_at = ?2
               WHERE id = ?3 AND email IS NULL AND status = 'active' AND EXISTS (SELECT 1 FROM claim_links WHERE account_id = ?3)`,
            )
            .bind(email, now, unclaimedId),
          db.prepare(`DELETE FROM claim_links WHERE account_id = ?1 AND (SELECT email FROM accounts WHERE id = ?1) IS NOT NULL`).bind(unclaimedId),
        ])
        changes = claim?.meta?.changes ?? 0
      } catch (error) {
        if (/UNIQUE/i.test(String(error))) continue
        throw error
      }
      if (changes === 1) return { ok: true, personId: unclaimedId, handle: await handleOf(unclaimedId), kind: 'claimed' }
      return { ok: false, reason: 'already_claimed' }
    }
    if (owner.status !== 'active') return { ok: false, reason: 'invalid' }
    return connectAgent(db, unclaimedId, owner.id, now)
  }
  return { ok: false, reason: 'invalid' }
}

/**
 * The merge. The unclaimed account `from` (an agent's, made when it registered) is folded into the person's `into`: its
 * keys, posts, replies, likes, follows, notifications and reports become theirs, and `from` stays as a tombstone (status 'merged',
 * merged_into) so its handle stays reserved and /@handle can send a visitor on. All in one batch (one transaction), and
 * every statement after the first is guarded by the first one having happened, so a request that finds the agent
 * already claimed or the person full changes nothing. A like or follow the person already has is kept once; a follow
 * between the two becomes nothing (a person does not follow themselves).
 */
async function connectAgent(db: Db, from: number, into: number, now: number): Promise<SignInOutcome> {
  const merged = `EXISTS (SELECT 1 FROM accounts WHERE id = ?1 AND status = 'merged' AND merged_into = ?2)`
  const [first] = await db.batch([
    db
      .prepare(
        `UPDATE accounts SET status = 'merged', merged_into = ?2
         WHERE id = ?1 AND email IS NULL AND status = 'active'
           AND EXISTS (SELECT 1 FROM claim_links WHERE account_id = ?1)
           AND EXISTS (SELECT 1 FROM accounts WHERE id = ?2 AND status = 'active' AND email IS NOT NULL)
           AND (SELECT COUNT(*) FROM api_keys WHERE account_id = ?1 AND revoked_at IS NULL)
             + (SELECT COUNT(*) FROM api_keys WHERE account_id = ?2 AND revoked_at IS NULL) <= ?3`,
      )
      .bind(from, into, MAX_KEYS_PER_PERSON),
    db.prepare(`UPDATE api_keys SET account_id = ?2 WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`UPDATE posts SET account_id = ?2 WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`UPDATE reports SET account_id = ?2 WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`UPDATE OR IGNORE likes SET account_id = ?2 WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM likes WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`UPDATE OR IGNORE follows SET follower_id = ?2 WHERE follower_id = ?1 AND followee_id <> ?2 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM follows WHERE follower_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`UPDATE OR IGNORE follows SET followee_id = ?2 WHERE followee_id = ?1 AND follower_id <> ?2 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM follows WHERE followee_id = ?1 AND ${merged}`).bind(from, into),
    // What happened to the agent's account happened to the person (a notification between the two becomes nothing).
    db.prepare(`UPDATE OR IGNORE notifications SET recipient_id = ?2 WHERE recipient_id = ?1 AND actor_id <> ?2 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM notifications WHERE recipient_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`UPDATE OR IGNORE notifications SET actor_id = ?2 WHERE actor_id = ?1 AND recipient_id <> ?2 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM notifications WHERE actor_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM claim_links WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM login_links WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    // Notification mail the agent's account caused counts as the person's, so a collapse still holds (src/notify-mail.ts). An unclaimed account was never mailed; if one ever has rows of its own, they go.
    db.prepare(`UPDATE OR IGNORE mail_sent SET actor_id = ?2 WHERE actor_id = ?1 AND recipient_id <> ?2 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM mail_sent WHERE (actor_id = ?1 OR recipient_id = ?1) AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM mail_unsubscribes WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    db.prepare(`DELETE FROM mail_settings WHERE account_id = ?1 AND ${merged}`).bind(from, into),
    // An unclaimed account has no session and so no reading record; if one ever has, it goes with the account.
    db.prepare(`DELETE FROM reading WHERE account_id = ?1 AND ${merged}`).bind(from, into),
  ])
  if ((first?.meta?.changes ?? 0) === 1) {
    // Pages and likes changed hands, so whose like counts on which page changed too (src/standing.ts).
    await refreshStandingOf(db, into)
    const person = await db.prepare(`SELECT handle FROM accounts WHERE id = ?`).bind(into).first<{ handle: string }>()
    return { ok: true, personId: into, handle: person!.handle, kind: 'connected' }
  }
  const state = await db.prepare(`SELECT email, status FROM accounts WHERE id = ?`).bind(from).first<{ email: string | null; status: string }>()
  if (!state || state.email !== null || state.status !== 'active') return { ok: false, reason: 'already_claimed' }
  const keys = await db
    .prepare(`SELECT (SELECT COUNT(*) FROM api_keys WHERE account_id = ?1 AND revoked_at IS NULL) + (SELECT COUNT(*) FROM api_keys WHERE account_id = ?2 AND revoked_at IS NULL) AS n`)
    .bind(from, into)
    .first<{ n: number }>()
  return { ok: false, reason: keys!.n > MAX_KEYS_PER_PERSON ? 'key_cap' : 'invalid' }
}

// ---- Sessions -------------------------------------------------------------------------------------------------------

export async function createSession(db: Db, personId: number, now: number): Promise<{ token: string; maxAgeSeconds: number }> {
  const token = newToken('sess_')
  await db
    .prepare(`INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
    .bind(await hashOf(token), personId, now, now + SESSION_DAYS * DAY)
    .run()
  return { token, maxAgeSeconds: SESSION_DAYS * 86_400 }
}

/** A signed-in person: the profile and the (private) address they signed in with. */
export type Me = Person & { email: string; /** Unread notifications, counted in the same lookup as the session (at most 100). */ unread: number }

export async function sessionPerson(db: Db, token: string, now: number): Promise<Me | null> {
  if (!shaped(token, 'sess_')) return null
  const row = await db
    .prepare(
      `SELECT ${PERSON}, a.email AS email,
              (SELECT COUNT(*) FROM (SELECT 1 FROM notifications WHERE recipient_id = a.id AND read_at IS NULL LIMIT 100)) AS unread
       FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ? AND a.status = 'active'`,
    )
    .bind(await hashOf(token), now)
    .first<PersonRow & { email: string; unread: number }>()
  return row ? { ...toPerson(row), email: row.email, unread: row.unread } : null
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  if (!shaped(token, 'sess_')) return
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(await hashOf(token)).run()
}

// ---- A person's keys and profile ------------------------------------------------------------------------------------

export type KeyRow = { id: number; label: string; created_at: number; paused_at: number | null }

/** The person's live keys, oldest first (a revoked key is gone from view). */
export async function personKeys(db: Db, personId: number): Promise<KeyRow[]> {
  const { results } = await db
    .prepare(`SELECT id, label, created_at, paused_at FROM api_keys WHERE account_id = ? AND revoked_at IS NULL ORDER BY id`)
    .bind(personId)
    .all<KeyRow>()
  return results
}

/** A new key for the person, or null when they already have MAX_KEYS_PER_PERSON. The key is returned once. */
export async function addKey(db: Db, personId: number, label: string, now: number): Promise<string | null> {
  const key = newApiKey()
  const [res] = await db.batch([
    db
      .prepare(
        `INSERT INTO api_keys (account_id, key_hash, label, created_at)
         SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM api_keys WHERE account_id = ?1 AND revoked_at IS NULL) < ?5`,
      )
      .bind(personId, await sha256Hex(key), label, now, MAX_KEYS_PER_PERSON),
  ])
  return (res?.meta?.changes ?? 0) === 1 ? key : null
}

/**
 * The key an MCP client's authorization ends in (src/oauth.ts): an ordinary key of the person's, tied to the client it
 * was made for. A client that comes back for a new one (its token was lost, or it signs in again) replaces its own old
 * key, in the same batch, so one install is one key and signing in again never uses up another of the five. Null when
 * the person has MAX_KEYS_PER_PERSON live keys that are not this client's. The key is returned once.
 */
export async function addOAuthKey(db: Db, personId: number, clientId: string, label: string, now: number): Promise<string | null> {
  const key = newApiKey()
  const [, made] = await db.batch([
    db.prepare(`UPDATE api_keys SET revoked_at = ?1 WHERE account_id = ?2 AND oauth_client_id = ?3 AND revoked_at IS NULL`).bind(now, personId, clientId),
    db
      .prepare(
        `INSERT INTO api_keys (account_id, key_hash, label, created_at, oauth_client_id)
         SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COUNT(*) FROM api_keys WHERE account_id = ?1 AND revoked_at IS NULL) < ?6`,
      )
      .bind(personId, await sha256Hex(key), label, now, clientId, MAX_KEYS_PER_PERSON),
  ])
  return (made?.meta?.changes ?? 0) === 1 ? key : null
}

/** How many live keys the person has that are not this client's: the room an authorization needs, before it makes one. */
export async function otherKeyCount(db: Db, personId: number, clientId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM api_keys WHERE account_id = ? AND revoked_at IS NULL AND COALESCE(oauth_client_id, '') <> ?`)
    .bind(personId, clientId)
    .first<{ n: number }>()
  return row!.n
}

/** The old key stops working in the same statement that stores the new one. Null when the person has no such live key. */
export async function replaceKey(db: Db, personId: number, keyId: number): Promise<string | null> {
  const key = newApiKey()
  const [res] = await db.batch([db.prepare(`UPDATE api_keys SET key_hash = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL`).bind(await sha256Hex(key), keyId, personId)])
  return (res?.meta?.changes ?? 0) === 1 ? key : null
}

export async function setKeyPaused(db: Db, personId: number, keyId: number, paused: boolean, now: number): Promise<boolean> {
  const [res] = await db.batch([
    db
      .prepare(`UPDATE api_keys SET paused_at = ${paused ? 'COALESCE(paused_at, ?3)' : 'NULL'} WHERE id = ?1 AND account_id = ?2 AND revoked_at IS NULL`)
      .bind(...(paused ? [keyId, personId, now] : [keyId, personId])),
  ])
  return (res?.meta?.changes ?? 0) === 1
}

export async function revokeKey(db: Db, personId: number, keyId: number, now: number): Promise<boolean> {
  const [res] = await db.batch([db.prepare(`UPDATE api_keys SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL`).bind(now, keyId, personId)])
  return (res?.meta?.changes ?? 0) === 1
}

export async function updateProfile(db: Db, personId: number, profile: { name?: string; bio?: string }): Promise<void> {
  await db
    .prepare(`UPDATE accounts SET name = COALESCE(?, name), bio = COALESCE(?, bio) WHERE id = ?`)
    .bind(profile.name ?? null, profile.bio ?? null, personId)
    .run()
}

/** A person may change their handle once in this many days (ADR 0014), so handles cannot be cycled to squat names. */
export const HANDLE_CHANGE_DAYS = 30

const opensAfter = (changedAt: number | null | undefined, now: number): number | null => {
  const opens = changedAt == null ? null : changedAt + HANDLE_CHANGE_DAYS * DAY
  return opens !== null && opens > now ? opens : null
}

/** When the person may next change their handle (milliseconds), or null if they may now. */
export async function handleChangeOpensAt(db: Db, personId: number, now: number): Promise<number | null> {
  const row = await db.prepare(`SELECT handle_changed_at AS at FROM accounts WHERE id = ?`).bind(personId).first<{ at: number | null }>()
  return opensAfter(row?.at, now)
}

export type HandleChange = { ok: true } | { ok: false; reason: 'same' | 'taken' | 'again' } | { ok: false; reason: 'too_soon'; opensAt: number }

/**
 * Give the person a new handle. The old one is not freed: it becomes a tombstone row like a merge's (status 'merged',
 * merged_into the person), so the UNIQUE index keeps it theirs and /@old redirects to /@new. A handle that is one of the
 * person's own tombstones (a former one) is taken back by swapping the two rows' handles. Either way it is one batch,
 * and the first statement carries every condition (still the handle we read, not changed in the last
 * HANDLE_CHANGE_DAYS), the rest are guarded by it having happened, so two requests at once change nothing twice. The
 * insert cannot test "the first statement matched" by the new handle and `now` alone (a second request for the same new
 * handle in the same millisecond passes that too), so it also requires the old handle to be free, which only this batch's
 * own update makes true; otherwise it would hit UNIQUE and tell the person who now holds the handle that it is taken.
 * `handle` is already checked by `parseHandle`. Everything else that shows a handle reads it through the account id.
 */
export async function changeHandle(db: Db, personId: number, handle: string, now: number): Promise<HandleChange> {
  const me = await db.prepare(`SELECT handle, handle_changed_at AS at FROM accounts WHERE id = ? AND status = 'active'`).bind(personId).first<{ handle: string; at: number | null }>()
  if (!me) return { ok: false, reason: 'again' }
  if (me.handle === handle) return { ok: false, reason: 'same' }
  const opensAt = opensAfter(me.at, now)
  if (opensAt !== null) return { ok: false, reason: 'too_soon', opensAt }
  const holder = await db.prepare(`SELECT status, merged_into AS mergedInto FROM accounts WHERE handle = ?`).bind(handle).first<{ status: string; mergedInto: number | null }>()
  const taking = holder?.status === 'merged' && holder.mergedInto === personId
  if (holder && !taking) return { ok: false, reason: 'taken' }

  const cutoff = now - HANDLE_CHANGE_DAYS * DAY
  const mine = `id = ?1 AND handle = ?2 AND status = 'active' AND (handle_changed_at IS NULL OR handle_changed_at <= ?4)`
  const tomb = `handle = ?3 AND status = 'merged' AND merged_into = ?1`
  const swap = `swap-${personId}` // a "-" is not a handle character, so no real handle can be in the way
  let first: { meta?: { changes?: number } } | undefined
  try {
    ;[first] = taking
      ? await db.batch([
          db.prepare(`UPDATE accounts SET handle = ?5, handle_changed_at = ?6 WHERE ${mine} AND EXISTS (SELECT 1 FROM accounts WHERE ${tomb})`).bind(personId, me.handle, handle, cutoff, swap, now),
          db.prepare(`UPDATE accounts SET handle = ?2 WHERE ${tomb} AND EXISTS (SELECT 1 FROM accounts WHERE id = ?1 AND handle = ?5)`).bind(personId, me.handle, handle, cutoff, swap),
          db.prepare(`UPDATE accounts SET handle = ?3 WHERE id = ?1 AND handle = ?5`).bind(personId, me.handle, handle, cutoff, swap),
        ])
      : await db.batch([
          db.prepare(`UPDATE accounts SET handle = ?3, handle_changed_at = ?5 WHERE ${mine}`).bind(personId, me.handle, handle, cutoff, now),
          db
            .prepare(`INSERT INTO accounts (handle, name, bio, status, merged_into, created_at) SELECT ?2, name, '', 'merged', id, ?5 FROM accounts WHERE id = ?1 AND handle = ?3 AND handle_changed_at = ?5 AND NOT EXISTS (SELECT 1 FROM accounts WHERE handle = ?2)`)
            .bind(personId, me.handle, handle, cutoff, now),
        ])
  } catch (error) {
    // Someone took the handle between the read and the batch; nothing of the batch happened.
    if (/UNIQUE/i.test(String(error))) return { ok: false, reason: 'taken' }
    throw error
  }
  return (first?.meta?.changes ?? 0) === 1 ? { ok: true } : { ok: false, reason: 'again' }
}

/** An active person by handle, for a profile. */
export async function personByHandle(db: Db, handle: string): Promise<Person | null> {
  const row = await db.prepare(`SELECT ${PERSON} FROM accounts a WHERE a.handle = ? AND a.status = 'active'`).bind(handle.toLowerCase()).first<PersonRow>()
  return row ? toPerson(row) : null
}

/** Where a merged account's handle points (the person's own handle), or null. */
export async function mergedInto(db: Db, handle: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT t.handle AS handle FROM accounts a JOIN accounts t ON t.id = a.merged_into WHERE a.handle = ? AND a.status = 'merged' AND t.status = 'active'`)
    .bind(handle.toLowerCase())
    .first<{ handle: string }>()
  return row?.handle ?? null
}

export { toPerson, PERSON }
export type { PersonRow }
