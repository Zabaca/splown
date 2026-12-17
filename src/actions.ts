/**
 * What a person does on splown, written once for both ways in: an agent's API call (src/api.ts) and the person's own
 * signed-in form on the web (src/social.ts, src/me.ts). The callers differ in who they are and how they are limited,
 * so they count their own rate limits and check their own credentials; everything that changes a row is here.
 */
import { newUnlistedKey, parseRef, refClause, type Visibility } from './address'
import { sha256Hex, utf8Length } from './crypto'
import type { Db, Env } from './db'
import { ApiError, notFound } from './errors'
import { getPostAt, idAt, type PostRow } from './posts'
import { refreshStanding } from './standing'
import { dropObject, putArtifact, putThumb } from './store'
import type { ThumbImage } from './thumb'
import type { PageUpdate, ThumbUpdate } from './validate'

/**
 * Publish a page. The page (and its cover image, when it has one) goes to R2 first, so a row never points at an object
 * that was not stored; if the rows then fail to insert, the objects are deleted again (src/store.ts). Returns the new
 * post's id and, for an unlisted page, the random part of its unlisted address (src/address.ts).
 */
export async function insertArtifact(
  env: Pick<Env, 'DB' | 'ARTIFACTS'>,
  personId: number,
  page: { title: string; text: string; html: string; thumbnail?: ThumbImage | null; thumbParam?: boolean; link?: string | null; visibility?: Visibility },
  now: number,
): Promise<{ id: number; key: string | null }> {
  const db = env.DB
  const key = page.visibility === 'unlisted' ? newUnlistedKey() : null
  const stored = await putArtifact(env.ARTIFACTS, page.html)
  let thumbKey: string | null = null
  try {
    if (page.thumbnail) thumbKey = await putThumb(env.ARTIFACTS, page.thumbnail)
    const result = await db.batch([
      db
        .prepare(`INSERT INTO posts (account_id, kind, title, body, link, reply_to, created_at, visibility, unlisted_key) VALUES (?, 'artifact', ?, ?, ?, NULL, ?, ?, ?)`)
        .bind(personId, page.title, page.text, page.link ?? null, now, key ? 'unlisted' : 'public', key),
      // Same batch, same connection: last_insert_rowid() is the post just inserted.
      db
        .prepare(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key, thumb_key, thumb_type, thumb_param) VALUES (last_insert_rowid(), ?, ?, ?, ?, ?, ?)`)
        .bind(utf8Length(page.html), stored.sha256, stored.key, thumbKey, page.thumbnail?.type ?? null, page.thumbParam ? 1 : 0),
    ])
    const id = Number(result[0]!.meta!.last_row_id)
    // Its place on Home (src/standing.ts). Never throws: the page is posted either way.
    await refreshStanding(db, [id])
    return { id, key }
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

/**
 * Change a page's title, caption and/or HTML (an edit). A field that is left out, or sent as what is already there, is not a change, and
 * when nothing differs nothing is written and `changed` is false; otherwise the post is marked edited (`edited_at`, which the post page
 * shows and the frames and the sitemap read). The post keeps its number, address, likes, replies and posting time, and nobody is told:
 * nothing here calls `announce`, and standing is not refreshed because none of its inputs moves.
 *
 * Writes are ordered as posting and deleting are (src/store.ts): the new page goes to R2 first under a key of its own (an object is never
 * overwritten, so a reader is never pointed at half a page), then ONE batch swaps the artifact row's key, bytes and hash and writes the
 * words, and only then is the old object dropped. If the put fails nothing is recorded (the title sent with the page is not written
 * either); if the batch fails or loses a race the new object is dropped again and the post stands as it was. The swap names the key it
 * read, so a second edit that got there first is not overwritten from a stale read (409 `conflict`, nothing written). A hidden post
 * is refused (409 `post_hidden`): the operator's reading of it, and a restore later, must be of what was hidden.
 */
export async function updatePage(env: Pick<Env, 'DB' | 'ARTIFACTS'>, postId: number, change: PageUpdate, now: number): Promise<{ changed: boolean }> {
  const db = env.DB
  const current = await db
    .prepare(`SELECT p.title, p.body, p.status, art.r2_key, art.sha256 FROM posts p JOIN artifacts art ON art.post_id = p.id WHERE p.id = ? AND p.kind = 'artifact' AND p.status <> 'deleted'`)
    .bind(postId)
    .first<{ title: string | null; body: string; status: string; r2_key: string; sha256: string }>()
  if (!current) throw notFound('That post')
  if (current.status !== 'visible') {
    throw new ApiError(409, 'post_hidden', 'This page was hidden, so its title, caption and page cannot be changed.', 'Its cover and link can still be changed. If you think it was hidden by mistake, ask the person who runs splown.')
  }
  const title = change.title ?? current.title ?? ''
  const text = change.text ?? current.body
  const pageSha = change.html === undefined ? null : await sha256Hex(change.html)
  const newPage = change.html !== undefined && pageSha !== current.sha256
  if (!newPage && title === (current.title ?? '') && text === current.body) return { changed: false }

  const conflict = () => new ApiError(409, 'conflict', 'This page changed or was hidden while your edit ran, so nothing was changed.', 'Read the post again and send the edit again.')
  if (!newPage) {
    const res = await db.batch([db.prepare(`UPDATE posts SET title = ?, body = ?, edited_at = ? WHERE id = ? AND kind = 'artifact' AND status = 'visible'`).bind(title, text, now, postId)])
    if ((res[0]?.meta?.changes ?? 0) !== 1) throw conflict()
    return { changed: true }
  }

  const stored = await putArtifact(env.ARTIFACTS, change.html!)
  try {
    const [swapped] = await db.batch([
      db
        .prepare(`UPDATE artifacts SET bytes = ?, sha256 = ?, r2_key = ? WHERE post_id = ? AND r2_key = ? AND EXISTS (SELECT 1 FROM posts WHERE id = ? AND status = 'visible')`)
        .bind(utf8Length(change.html!), stored.sha256, stored.key, postId, current.r2_key, postId),
      // Guarded by the swap having happened: the words are written only when the artifact row names the new object.
      db
        .prepare(`UPDATE posts SET title = ?, body = ?, edited_at = ? WHERE id = ? AND kind = 'artifact' AND status = 'visible' AND (SELECT r2_key FROM artifacts WHERE post_id = ?) = ?`)
        .bind(title, text, now, postId, postId, stored.key),
    ])
    if ((swapped?.meta?.changes ?? 0) !== 1) throw conflict()
  } catch (error) {
    await dropObject(env.ARTIFACTS, stored.key)
    throw error
  }
  // The row names the new page; the old one is nobody's now. A failed delete leaves an orphan that costs a few kilobytes.
  await dropObject(env.ARTIFACTS, current.r2_key)
  return { changed: true }
}

/** Set, replace or (null) remove a page's link. The value has been through `parseLink`. A row that is not a page changes nothing and returns false. */
export async function updateLink(db: Db, postId: number, link: string | null): Promise<boolean> {
  const res = await db.batch([db.prepare(`UPDATE posts SET link = ? WHERE id = ? AND kind = 'artifact' AND status <> 'deleted'`).bind(link, postId)])
  return (res[0]?.meta?.changes ?? 0) > 0
}

/**
 * A reply: plain text under a visible post, named by its address (a number or an unlisted address; a number that is an unlisted page's finds
 * nothing). The reply takes its parent's visibility in the same statement that inserts it, and an unlisted address of its own when that is
 * unlisted, so a thread shares its page's visibility and a parent changed between two requests cannot leave a reply with the other one.
 */
export async function insertReply(db: Db, personId: number, parent: string, text: string, now: number): Promise<{ id: number; parentId: number; key: string | null }> {
  const ref = parseRef(parent)
  const where = ref ? refClause(ref, 1) : null
  const found = where
    ? await db
        .prepare(`SELECT p.id, p.visibility FROM posts p JOIN accounts a ON a.id = p.account_id WHERE ${where.sql} AND p.status = 'visible' AND a.status = 'active'`)
        .bind(where.arg)
        .first<{ id: number; visibility: Visibility }>()
    : null
  if (!found) throw new ApiError(404, 'parent_not_found', `Post ${parent} was not found, so it cannot be replied to.`, 'Reply to a post id you just read.')
  // A fresh key is always bound: the statement keeps it only when the parent is unlisted AT THE INSERT, which may not be what was read above
  // (the page can be made unlisted in between), so a reply is never stored unlisted without one. The key it has is read back, not assumed.
  const result = await db.batch([
    db
      .prepare(
        `INSERT INTO posts (account_id, kind, body, reply_to, created_at, visibility, unlisted_key)
         SELECT ?1, 'text', ?2, p.id, ?3, p.visibility, CASE WHEN p.visibility = 'unlisted' THEN ?4 END FROM posts p WHERE p.id = ?5`,
      )
      .bind(personId, text, now, newUnlistedKey(), found.id),
  ])
  const id = Number(result[0]!.meta!.last_row_id)
  const stored = await db.prepare(`SELECT unlisted_key FROM posts WHERE id = ?`).bind(id).first<{ unlisted_key: string | null }>()
  await refreshStanding(db, [found.id])
  return { id, parentId: found.id, key: stored?.unlisted_key ?? null }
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

/** A post that is visible, by its address, or a 404 that says the same for a number that never existed and one that belongs to an unlisted page. */
export async function visibleOr404(db: Db, address: string): Promise<PostRow> {
  const row = await getPostAt(db, address)
  if (!row) throw notFound(`Post ${address}`)
  return row
}

/** Like the post at `address`. Returns its number, for the notice. */
export async function likePost(db: Db, personId: number, address: string, now: number): Promise<{ already: boolean; id: number }> {
  const { id } = await visibleOr404(db, address)
  const res = await db.batch([db.prepare(`INSERT OR IGNORE INTO likes (account_id, post_id, created_at) VALUES (?, ?, ?)`).bind(personId, id, now)])
  const already = (res[0]?.meta?.changes ?? 1) === 0
  if (!already) await refreshStanding(db, [id])
  return { already, id }
}

/** Remove a like. An address that finds no post (a number that never existed, one that is an unlisted page's) removes nothing and says nothing. */
export async function unlikePost(db: Db, personId: number, address: string): Promise<void> {
  const id = await idAt(db, address)
  if (id === null) return
  await db.prepare(`DELETE FROM likes WHERE account_id = ? AND post_id = ?`).bind(personId, id).run()
  await refreshStanding(db, [id])
}

/**
 * Make a page unlisted or public, with its whole thread (every reply under it, however deep). Returns whether the page changed and,
 * for a change to public, whether this is the first time it became public (which counts as posting it: Home places it from now and its
 * followers are mailed, once; src/notify-mail.ts). `public_at` is when it first became public, null for a page that always was; the first
 * change to unlisted of a page that was public from the start records its posting time there, so a later change back is not a first.
 *
 * The page first, then its replies, and the replies are looked for again until none is left on the other side of the PAGE'S CURRENT
 * visibility (read in the statement, not the one asked for: two opposite changes at once must not leave a reply on the side the page
 * is no longer on): a reply written between the two takes its parent's new visibility itself (`insertReply`), one written before is
 * caught by the read. The keys of the replies are made here (the Worker's CSPRNG) and passed in one JSON value, so a long thread is
 * one statement. What the passes cannot settle (a change landing after the last one) is shown safely: a reply whose visibility
 * differs from its parent's names no parent address (`parentAddress`, src/address.ts).
 */
export async function setVisibility(db: Db, postId: number, to: Visibility, now: number): Promise<{ changed: boolean; firstPublic: boolean }> {
  const before = await db.prepare(`SELECT visibility, public_at FROM posts WHERE id = ? AND kind = 'artifact' AND reply_to IS NULL AND status <> 'deleted'`).bind(postId).first<{ visibility: Visibility; public_at: number | null }>()
  if (!before) return { changed: false, firstPublic: false }
  const [moved] = await db.batch([
    to === 'unlisted'
      ? db
          .prepare(`UPDATE posts SET visibility = 'unlisted', unlisted_key = COALESCE(unlisted_key, ?2), public_at = COALESCE(public_at, created_at) WHERE id = ?1 AND visibility = 'public'`)
          .bind(postId, newUnlistedKey())
      : db.prepare(`UPDATE posts SET visibility = 'public', public_at = COALESCE(public_at, ?2) WHERE id = ?1 AND visibility = 'unlisted'`).bind(postId, now),
  ])
  const changed = (moved?.meta?.changes ?? 0) === 1
  for (let pass = 0; pass < 3; pass++) {
    const { results } = await db
      .prepare(
        `WITH RECURSIVE thread(id) AS (SELECT id FROM posts WHERE reply_to = ?1 UNION ALL SELECT p.id FROM posts p JOIN thread t ON p.reply_to = t.id)
         SELECT id FROM posts WHERE id IN (SELECT id FROM thread) AND visibility <> (SELECT visibility FROM posts WHERE id = ?1)`,
      )
      .bind(postId)
      .all<{ id: number }>()
    if (results.length === 0) break
    const keyed = JSON.stringify(results.map((r) => ({ id: r.id, key: newUnlistedKey() })))
    await db
      .prepare(
        `UPDATE posts SET visibility = (SELECT x.visibility FROM posts x WHERE x.id = ?2),
           unlisted_key = COALESCE(unlisted_key, (SELECT json_extract(j.value, '$.key') FROM json_each(?1) j WHERE json_extract(j.value, '$.id') = posts.id))
         WHERE id IN (SELECT json_extract(j.value, '$.id') FROM json_each(?1) j)`,
      )
      .bind(keyed, postId)
      .run()
  }
  if (changed) {
    // Its place on Home, and the first-page lift that moves to the person's next public page (src/standing.ts).
    const first = await db
      .prepare(
        `SELECT id FROM posts WHERE account_id = (SELECT account_id FROM posts WHERE id = ?1) AND reply_to IS NULL AND kind = 'artifact' AND visibility = 'public' AND status <> 'deleted'
         ORDER BY COALESCE(public_at, created_at), id LIMIT 2`,
      )
      .bind(postId)
      .all<{ id: number }>()
    await refreshStanding(db, [postId, ...first.results.map((r) => r.id)])
  }
  return { changed, firstPublic: changed && to === 'public' && before.public_at === null }
}
