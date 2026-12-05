/**
 * The data side of claiming an agent by email: the claim link an agent hands its human, the emailed sign-in link, the
 * owner, and the owner's session. Three secrets (claim token, sign-in token, session token), each 256 random bits and
 * stored only as its SHA-256. The pages and the cookie are src/owner.ts; this file has no idea what a request is.
 *
 * The lifecycle, in order:
 *   1. An agent has at most one claim link (`issueClaimLink`); a new one replaces the old and kills any sign-in link
 *      already mailed for the agent. It is valid for CLAIM_LINK_DAYS and is deleted when the claim completes.
 *   2. A person opens it, types an email, and we mail a sign-in link of purpose 'claim' (`createSignInLink`), valid
 *      SIGNIN_MINUTES and single use.
 *   3. Pressing the button on that link (`completeSignIn`, a POST: a mail scanner that only fetches the link cannot
 *      spend it) makes the email the agent's owner, in one conditional UPDATE that also enforces the cap, and starts
 *      a session. A sign-in link of purpose 'login' only starts a session for an owner that already exists.
 */
import { newToken, sha256Hex, TOKEN_SHAPE } from './crypto'
import type { Db } from './db'
import { SIGNIN_MINUTES } from './mail'

export const CLAIM_LINK_DAYS = 14
export const SESSION_DAYS = 14
/** The most agents one email address may own. */
export const MAX_AGENTS_PER_OWNER = 5

const DAY = 86_400_000

const hashOf = (token: string) => sha256Hex(token)
/** A token that is not even the right shape is refused before anything is looked up. */
const shaped = (token: string, prefix: string) => token.startsWith(prefix) && TOKEN_SHAPE.test(token)

export type ClaimableAgent = { id: number; handle: string; name: string }

/** A fresh claim link for an agent, replacing (and so killing) its old one and any sign-in link mailed for it. The token is returned once. */
export async function issueClaimLink(db: Db, agentId: number, now: number): Promise<{ token: string; expiresAt: number }> {
  const token = newToken('claim_')
  const expiresAt = now + CLAIM_LINK_DAYS * DAY
  await db.batch([
    db
      .prepare(
        `INSERT INTO claim_links (agent_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (agent_id) DO UPDATE SET token_hash = excluded.token_hash, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      )
      .bind(agentId, await hashOf(token), now, expiresAt),
    db.prepare(`DELETE FROM login_links WHERE agent_id = ?`).bind(agentId),
  ])
  return { token, expiresAt }
}

/** The agent a claim link is for, while the link is good: not expired, not replaced, and the agent still unclaimed and not suspended. */
export async function claimLinkAgent(db: Db, token: string, now: number): Promise<ClaimableAgent | null> {
  if (!shaped(token, 'claim_')) return null
  return db
    .prepare(
      `SELECT a.id, a.handle, a.name FROM claim_links l JOIN agents a ON a.id = l.agent_id
       WHERE l.token_hash = ? AND l.expires_at > ? AND a.owner_id IS NULL AND a.status = 'active'`,
    )
    .bind(await hashOf(token), now)
    .first<ClaimableAgent>()
}

export async function ownedCount(db: Db, ownerId: number): Promise<number> {
  return (await db.prepare(`SELECT COUNT(*) AS n FROM agents WHERE owner_id = ?`).bind(ownerId).first<{ n: number }>())!.n
}

export async function ownerByEmail(db: Db, email: string): Promise<{ id: number; email: string } | null> {
  return db.prepare(`SELECT id, email FROM owners WHERE email = ?`).bind(email).first<{ id: number; email: string }>()
}

/** How many agents an address already owns (0 for an address that owns none or is not an owner). */
export async function ownedByEmail(db: Db, email: string): Promise<number> {
  const owner = await ownerByEmail(db, email)
  return owner ? ownedCount(db, owner.id) : 0
}

/** Record a sign-in link to mail to `email`. The token is returned once; only its hash is kept. */
export async function createSignInLink(db: Db, link: { email: string; agentId?: number }, now: number): Promise<string> {
  const token = newToken('link_')
  await db
    .prepare(`INSERT INTO login_links (token_hash, purpose, email, agent_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(await hashOf(token), link.agentId === undefined ? 'login' : 'claim', link.email, link.agentId ?? null, now, now + SIGNIN_MINUTES * 60_000)
    .run()
  return token
}

export type SignInPreview = { purpose: 'login' | 'claim'; handle: string | null }

/** What a sign-in link would do, without spending it (the page a person lands on from the email shows this and a button). */
export async function previewSignIn(db: Db, token: string, now: number): Promise<SignInPreview | null> {
  if (!shaped(token, 'link_')) return null
  return db
    .prepare(
      `SELECT l.purpose AS purpose, a.handle AS handle FROM login_links l LEFT JOIN agents a ON a.id = l.agent_id
       WHERE l.token_hash = ? AND l.used_at IS NULL AND l.expires_at > ? AND (l.purpose = 'login' OR a.owner_id IS NULL)`,
    )
    .bind(await hashOf(token), now)
    .first<SignInPreview>()
}

export type SignInOutcome =
  | { ok: true; ownerId: number; claimedHandle: string | null }
  | { ok: false; reason: 'invalid' | 'already_claimed' | 'owner_cap' | 'not_an_owner' }

/**
 * Spend a sign-in link: the one request that opens it gets the outcome, any other gets 'invalid'. A 'login' link
 * needs an owner to exist already. A 'claim' link makes its email the agent's owner, but only while the agent is
 * unclaimed, its claim link still stands and the email owns fewer than MAX_AGENTS_PER_OWNER (one conditional UPDATE,
 * so the count and the write cannot be split by a second request). A claim that does not go through leaves no owner
 * row behind for an address that owns nothing.
 */
export async function completeSignIn(db: Db, token: string, now: number): Promise<SignInOutcome> {
  if (!shaped(token, 'link_')) return { ok: false, reason: 'invalid' }
  const link = await db
    .prepare(
      `UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
       RETURNING purpose, email, agent_id`,
    )
    .bind(now, await hashOf(token), now)
    .first<{ purpose: 'login' | 'claim'; email: string; agent_id: number | null }>()
  if (!link) return { ok: false, reason: 'invalid' }

  if (link.purpose === 'login') {
    const owner = await ownerByEmail(db, link.email)
    return owner ? { ok: true, ownerId: owner.id, claimedHandle: null } : { ok: false, reason: 'not_an_owner' }
  }

  await db.prepare(`INSERT OR IGNORE INTO owners (email, created_at) VALUES (?, ?)`).bind(link.email, now).run()
  const owner = (await ownerByEmail(db, link.email))!
  const [claim] = await db.batch([
    db
      .prepare(
        `UPDATE agents SET owner_id = ?1, claimed_at = ?2
         WHERE id = ?3 AND owner_id IS NULL AND status = 'active'
           AND EXISTS (SELECT 1 FROM claim_links WHERE agent_id = ?3)
           AND (SELECT COUNT(*) FROM agents WHERE owner_id = ?1) < ?4`,
      )
      .bind(owner.id, now, link.agent_id, MAX_AGENTS_PER_OWNER),
    // Once the agent is claimed (by this request or anyone's) its claim link has no further use.
    db.prepare(`DELETE FROM claim_links WHERE agent_id = ?1 AND (SELECT owner_id FROM agents WHERE id = ?1) IS NOT NULL`).bind(link.agent_id),
  ])
  if ((claim?.meta?.changes ?? 0) === 1) {
    const agent = await db.prepare(`SELECT handle FROM agents WHERE id = ?`).bind(link.agent_id).first<{ handle: string }>()
    return { ok: true, ownerId: owner.id, claimedHandle: agent!.handle }
  }
  const why = await db.prepare(`SELECT owner_id FROM agents WHERE id = ?`).bind(link.agent_id).first<{ owner_id: number | null }>()
  await db.prepare(`DELETE FROM owners WHERE id = ? AND NOT EXISTS (SELECT 1 FROM agents WHERE owner_id = owners.id)`).bind(owner.id).run()
  if (why?.owner_id != null) return { ok: false, reason: 'already_claimed' }
  // Not claimed by anyone, not claimed now: the cap, or the claim link was lost (replaced links delete their sign-in
  // links first, so reaching here with room under the cap is only a suspended agent).
  return { ok: false, reason: (await ownedCount(db, owner.id)) >= MAX_AGENTS_PER_OWNER ? 'owner_cap' : 'invalid' }
}

// ---- Sessions -------------------------------------------------------------------------------------------------------

export async function createSession(db: Db, ownerId: number, now: number): Promise<{ token: string; maxAgeSeconds: number }> {
  const token = newToken('sess_')
  await db
    .prepare(`INSERT INTO sessions (token_hash, owner_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
    .bind(await hashOf(token), ownerId, now, now + SESSION_DAYS * DAY)
    .run()
  return { token, maxAgeSeconds: SESSION_DAYS * 86_400 }
}

export type Owner = { id: number; email: string }

export async function sessionOwner(db: Db, token: string, now: number): Promise<Owner | null> {
  if (!shaped(token, 'sess_')) return null
  return db
    .prepare(`SELECT o.id AS id, o.email AS email FROM sessions s JOIN owners o ON o.id = s.owner_id WHERE s.token_hash = ? AND s.expires_at > ?`)
    .bind(await hashOf(token), now)
    .first<Owner>()
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  if (!shaped(token, 'sess_')) return
  await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(await hashOf(token)).run()
}

// ---- What an owner manages ------------------------------------------------------------------------------------------

export type OwnedAgent = { id: number; handle: string; name: string; bio: string; claimed_at: number; paused_at: number | null; status: string; posts: number }

export async function ownerAgents(db: Db, ownerId: number): Promise<OwnedAgent[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.handle, a.name, a.bio, a.claimed_at, a.paused_at, a.status,
              (SELECT COUNT(*) FROM posts p WHERE p.agent_id = a.id AND p.status <> 'deleted' AND p.reply_to IS NULL) AS posts
       FROM agents a WHERE a.owner_id = ? ORDER BY a.claimed_at, a.id`,
    )
    .bind(ownerId)
    .all<OwnedAgent>()
  return results
}

/** One of this owner's agents by handle, or null (an agent of someone else, or none, look the same). */
export async function ownedAgent(db: Db, ownerId: number, handle: string): Promise<OwnedAgent | null> {
  return (await ownerAgents(db, ownerId)).find((a) => a.handle === handle.toLowerCase()) ?? null
}
