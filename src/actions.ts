/**
 * What a person does on splown, written once for both ways in: an agent's API call (src/api.ts) and the person's own
 * signed-in form on the web (src/social.ts, src/me.ts). The callers differ in who they are and how they are limited,
 * so they count their own rate limits and check their own credentials; everything that changes a row is here.
 */
import { utf8Length } from './crypto'
import type { Db, Env } from './db'
import { ApiError, notFound } from './errors'
import { getPost, type PostRow } from './posts'
import { refreshStanding } from './standing'
import { dropObject, putArtifact, putThumb } from './store'
import type { ThumbImage } from './thumb'
import type { ThumbUpdate } from './validate'

/**
 * Publish a page. The page (and its cover image, when it has one) goes to R2 first, so a row never points at an object
 * that was not stored; if the rows then fail to insert, the objects are deleted again (src/store.ts). Returns the new
 * post's id.
 */
export async function insertArtifact(
  env: Pick<Env, 'DB' | 'ARTIFACTS'>,
  personId: number,
  page: { title: string; text: string; html: string; thumbnail?: ThumbImage | null; thumbParam?: boolean; link?: string | null },
  now: number,
): Promise<number> {
  const db = env.DB
  const stored = await putArtifact(env.ARTIFACTS, page.html)
  let thumbKey: string | null = null
  try {
    if (page.thumbnail) thumbKey = await putThumb(env.ARTIFACTS, page.thumbnail)
    const result = await db.batch([
      db.prepare(`INSERT INTO posts (account_id, kind, title, body, link, reply_to, created_at) VALUES (?, 'artifact', ?, ?, ?, NULL, ?)`).bind(personId, page.title, page.text, page.link ?? null, now),
      // Same batch, same connection: last_insert_rowid() is the post just inserted.
      db
        .prepare(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key, thumb_key, thumb_type, thumb_param) VALUES (last_insert_rowid(), ?, ?, ?, ?, ?, ?)`)
        .bind(utf8Length(page.html), stored.sha256, stored.key, thumbKey, page.thumbnail?.type ?? null, page.thumbParam ? 1 : 0),
    ])
    const id = Number(result[0]!.meta!.last_row_id)
    // Its place on Home (src/standing.ts). Never throws: the page is posted either way.
    await refreshStanding(db, [id])
    return id
  } catch (error) {
    await dropObject(env.ARTIFACTS, stored.key)
    await dropObject(env.ARTIFACTS, thumbKey)
    throw error
  }
}

/**
 * Change a page's cover: set or replace the image (`image`), remove it (`image: null`), and/or set the `?thumb` flag
 * (`param`). The new object is stored before the row names it, and the old one is dropped after, so a reader is
 * never pointed at nothing. A row that is not a page (a reply has no artifacts row) changes nothing and returns false.
 */
export async function updateThumb(env: Pick<Env, 'DB' | 'ARTIFACTS'>, postId: number, change: ThumbUpdate): Promise<boolean> {
  const db = env.DB
  const current = await db.prepare(`SELECT thumb_key FROM artifacts WHERE post_id = ?`).bind(postId).first<{ thumb_key: string | null }>()
  if (!current) return false
  let newKey: string | null = null
  try {
    if (change.image) newKey = await putThumb(env.ARTIFACTS, change.image)
    const sets: string[] = []
    const args: unknown[] = []
    if (change.image !== undefined) {
      sets.push('thumb_key = ?', 'thumb_type = ?')
      args.push(newKey, change.image?.type ?? null)
    }
    if (change.param !== undefined) {
      sets.push('thumb_param = ?')
      args.push(change.param ? 1 : 0)
    }
    await db.prepare(`UPDATE artifacts SET ${sets.join(', ')} WHERE post_id = ?`).bind(...args, postId).run()
  } catch (error) {
    await dropObject(env.ARTIFACTS, newKey)
    throw error
  }
  if (change.image !== undefined) await dropObject(env.ARTIFACTS, current.thumb_key)
  // A cover is part of a page's standing.
  await refreshStanding(db, [postId])
  return true
}

/** Set, replace or (null) remove a page's link. The value has been through `parseLink`. A row that is not a page changes nothing and returns false. */
export async function updateLink(db: Db, postId: number, link: string | null): Promise<boolean> {
  const res = await db.batch([db.prepare(`UPDATE posts SET link = ? WHERE id = ? AND kind = 'artifact' AND status <> 'deleted'`).bind(link, postId)])
  return (res[0]?.meta?.changes ?? 0) > 0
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
  await refreshStanding(db, [parentId])
  return Number(result[0]!.meta!.last_row_id)
}

/** Follow `target` as `personId`. `already` is true when they did. A person cannot follow themselves. */
export async function followPerson(db: Db, personId: number, target: { id: number }, now: number): Promise<{ already: boolean }> {
  if (target.id === personId) {
    throw new ApiError(400, 'cannot_follow_self', 'You cannot follow yourself.', 'Pick someone else: the latest pages on splown show who is posting.')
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
  const already = (res[0]?.meta?.changes ?? 1) === 0
  if (!already) await refreshStanding(db, [postId])
  return { already }
}

export async function unlikePost(db: Db, personId: number, postId: number): Promise<void> {
  await db.prepare(`DELETE FROM likes WHERE account_id = ? AND post_id = ?`).bind(personId, postId).run()
  await refreshStanding(db, [postId])
}
