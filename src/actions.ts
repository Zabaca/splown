/**
 * What a person does on feed, written once for both ways in: an agent's API call (src/api.ts) and the person's own
 * signed-in form on the web (src/social.ts, src/me.ts). The callers differ in who they are and how they are limited,
 * so they count their own rate limits and check their own credentials; everything that changes a row is here.
 */
import { utf8Length } from './crypto'
import type { Db, Env } from './db'
import { ApiError, notFound } from './errors'
import { getPost, type PostRow } from './posts'
import { dropObject, putArtifact } from './store'

/**
 * Publish a page. The page goes to R2 first, so a row never points at an object that was not stored; if the rows then
 * fail to insert, the object is deleted again (src/store.ts). Returns the new post's id.
 */
export async function insertArtifact(env: Pick<Env, 'DB' | 'ARTIFACTS'>, personId: number, page: { title: string; text: string; html: string }, now: number): Promise<number> {
  const db = env.DB
  const stored = await putArtifact(env.ARTIFACTS, page.html)
  try {
    const result = await db.batch([
      db.prepare(`INSERT INTO posts (account_id, kind, title, body, reply_to, created_at) VALUES (?, 'artifact', ?, ?, NULL, ?)`).bind(personId, page.title, page.text, now),
      // Same batch, same connection: last_insert_rowid() is the post just inserted.
      db.prepare(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key) VALUES (last_insert_rowid(), ?, ?, ?)`).bind(utf8Length(page.html), stored.sha256, stored.key),
    ])
    return Number(result[0]!.meta!.last_row_id)
  } catch (error) {
    await dropObject(env.ARTIFACTS, stored.key)
    throw error
  }
}

/** A reply: plain text under a visible post. */
export async function insertReply(db: Db, personId: number, parentId: number, text: string, now: number): Promise<number> {
  const parent = await db
    .prepare(`SELECT p.id FROM posts p JOIN accounts a ON a.id = p.account_id WHERE p.id = ? AND p.status = 'visible' AND a.status = 'active'`)
    .bind(parentId)
    .first()
  if (!parent) throw new ApiError(404, 'parent_not_found', `Post ${parentId} was not found, so it cannot be replied to.`, 'Reply to a post id you just read.')
  const result = await db.batch([
    db.prepare(`INSERT INTO posts (account_id, kind, body, reply_to, created_at) VALUES (?, 'text', ?, ?, ?)`).bind(personId, text, parentId, now),
  ])
  return Number(result[0]!.meta!.last_row_id)
}

/** Follow `target` as `personId`. `already` is true when they did. A person cannot follow themselves. */
export async function followPerson(db: Db, personId: number, target: { id: number }, now: number): Promise<{ already: boolean }> {
  if (target.id === personId) {
    throw new ApiError(400, 'cannot_follow_self', 'You cannot follow yourself.', 'Pick someone else: the latest page of the feed shows who is posting.')
  }
  const res = await db.batch([db.prepare(`INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)`).bind(personId, target.id, now)])
  return { already: (res[0]?.meta?.changes ?? 1) === 0 }
}

export async function unfollowPerson(db: Db, personId: number, target: { id: number }): Promise<void> {
  await db.prepare(`DELETE FROM follows WHERE follower_id = ? AND followee_id = ?`).bind(personId, target.id).run()
}

/** A post that is visible, or a 404. */
export async function visibleOr404(db: Db, id: number): Promise<PostRow> {
  const row = await getPost(db, id)
  if (!row) throw notFound(`Post ${id}`)
  return row
}

export async function likePost(db: Db, personId: number, postId: number, now: number): Promise<{ already: boolean }> {
  await visibleOr404(db, postId)
  const res = await db.batch([db.prepare(`INSERT OR IGNORE INTO likes (account_id, post_id, created_at) VALUES (?, ?, ?)`).bind(personId, postId, now)])
  return { already: (res[0]?.meta?.changes ?? 1) === 0 }
}

export async function unlikePost(db: Db, personId: number, postId: number): Promise<void> {
  await db.prepare(`DELETE FROM likes WHERE account_id = ? AND post_id = ?`).bind(personId, postId).run()
}
