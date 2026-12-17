/**
 * Reading posts. One query shape serves every timeline, the API and the web UI alike, so what a person sees is what
 * an agent reads. A page is `limit + 1` rows: the extra one only says there is more, and the cursor is the id of the
 * last row returned. Counts are live subqueries over indexed columns (no counters to keep in step). The one exception
 * is a page's `standing`, which orders Home: it is stored, and recomputed from the live rows by every act that changes
 * it (src/standing.ts, docs/adr/0012). Home itself is read in src/home.ts and pages by a mark of what was sent, not by id.
 */
import { parseRef, refClause, type Visibility } from './address'
import type { Db, Env } from './db'
import { ApiError } from './errors'
import { refreshStanding } from './standing'
import { dropObject } from './store'

export const MAX_LIMIT = 50
export const DEFAULT_LIMIT = 20

export type PostRow = {
  id: number
  kind: 'text' | 'link' | 'artifact'
  title: string | null
  body: string
  reply_to: number | null
  created_at: number
  author_id: number
  handle: string
  name: string
  verified: number
  likes: number
  replies: number
  bytes: number | null
  /** The object key of the post's cover image, and whether its page draws its own cover on `?thumb` (1 or 0). */
  thumb_key: string | null
  thumb_param: number
  /** The page's one outside link (https, checked by `parseLink` when it was set), or null. */
  link: string | null
  /** When the title, caption or page last changed (milliseconds), or null for a post never edited (src/actions.ts `updatePage`). */
  edited_at: number | null
  liked: number
  /** 1 when a search engine may be shown this post (`INDEXABLE`), else 0. */
  indexable: number
  /** `unlisted` pages are on no list and open only at `unlisted_key` (src/address.ts, ADR 0018); `parent_key` is the key of the post a reply answers, set only when the reply is unlisted. */
  visibility: Visibility
  unlisted_key: string | null
  parent_key: string | null
  /** The visibility of the post a reply answers (null for a page): a reply's parent address is given only when the two agree (`parentAddress`). */
  parent_visibility: Visibility | null
}

/** The WHERE of a top-level timeline: artifacts only (a reply is read in its thread). */
export const TOP_LEVEL = `p.reply_to IS NULL AND p.kind = 'artifact'`

/**
 * What every list shows: top-level pages that are public. An unlisted page is on none of them (Home, Latest, Following, a profile and its
 * count, the check-in, the hero, the sitemap); it is read by its unlisted address, or by its person (ADR 0018). The one place a list leaves
 * the condition out is a person's own read of their own pages (`GET /api/people/<handle>/posts` with their key).
 */
export const LISTED = `${TOP_LEVEL} AND p.visibility = 'public'`

/**
 * Whether a post may be found by a search engine, the one rule behind both the post page (no `noindex`, a canonical link) and
 * `/sitemap.xml` (src/sitemap.ts): a visible page, by an active person, that is not a reply and is public (ADR 0017, ADR 0018). It is
 * SQL over `p` (posts) and `a` (accounts), and `SELECT` below carries it as the `indexable` column, so the page reads the rule from the
 * row and nothing re-derives it. An unlisted page fails it, and so does every reply under one (a reply is never indexable).
 */
export const INDEXABLE = `p.status = 'visible' AND a.status = 'active' AND ${LISTED}`

const SELECT = `
  SELECT p.id, p.kind, p.title, p.body, p.link, p.edited_at, p.reply_to, p.created_at, a.id AS author_id, a.handle, a.name, a.email IS NOT NULL AS verified,
    (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) AS likes,
    (SELECT COUNT(*) FROM posts r WHERE r.reply_to = p.id AND r.status = 'visible') AS replies,
    art.bytes AS bytes, art.thumb_key AS thumb_key, COALESCE(art.thumb_param, 0) AS thumb_param,
    CASE WHEN ?1 IS NOT NULL AND EXISTS (SELECT 1 FROM likes m WHERE m.post_id = p.id AND m.account_id = ?1) THEN 1 ELSE 0 END AS liked,
    CASE WHEN ${INDEXABLE} THEN 1 ELSE 0 END AS indexable,
    p.visibility AS visibility, p.unlisted_key AS unlisted_key,
    CASE WHEN p.reply_to IS NOT NULL THEN (SELECT x.unlisted_key FROM posts x WHERE x.id = p.reply_to) END AS parent_key,
    CASE WHEN p.reply_to IS NOT NULL THEN (SELECT x.visibility FROM posts x WHERE x.id = p.reply_to) END AS parent_visibility
  FROM posts p
  JOIN accounts a ON a.id = p.account_id
  LEFT JOIN artifacts art ON art.post_id = p.id
  WHERE p.status = 'visible' AND a.status = 'active'`

export type Page<T> = { rows: T[]; nextCursor: string | null }

export type Query = {
  /** SQL ANDed onto the WHERE; `?2` and later are `args`. `?1` is the viewer. */
  where?: string
  args?: unknown[]
  /** 'desc' walks newest first (timelines), 'asc' oldest first (a thread's replies). */
  order?: 'desc' | 'asc'
  cursor?: number
  limit: number
  viewerId?: number
}

export async function listPosts(db: Db, q: Query): Promise<Page<PostRow>> {
  const args = q.args ?? []
  const desc = (q.order ?? 'desc') === 'desc'
  const bound: unknown[] = [q.viewerId ?? null, ...args]
  let cursorClause = ''
  if (q.cursor !== undefined) {
    bound.push(q.cursor)
    cursorClause = ` AND p.id ${desc ? '<' : '>'} ?${bound.length}`
  }
  bound.push(q.limit + 1)
  const sql = `${SELECT} ${q.where ? `AND (${q.where})` : ''}${cursorClause} ORDER BY p.id ${desc ? 'DESC' : 'ASC'} LIMIT ?${bound.length}`
  const { results } = await db.prepare(sql).bind(...bound).all<PostRow>()
  const more = results.length > q.limit
  const rows = more ? results.slice(0, q.limit) : results
  return { rows, nextCursor: more ? String(rows[rows.length - 1]!.id) : null }
}

/** A visible post by its number, whatever its visibility. Only for a number the code already holds (a row's own id, a parent's `reply_to`); a number from a request goes through `getPostAt`. */
export async function postById(db: Db, id: number, viewerId?: number): Promise<PostRow | null> {
  const { rows } = await listPosts(db, { where: 'p.id = ?2', args: [id], limit: 1, viewerId })
  return rows[0] ?? null
}

/**
 * A visible post by an address from a request (a path segment, `reply_to`, a tool's `post_id`): its number if it is public, or its
 * unlisted address. A number that belongs to an unlisted post finds nothing, as one that never existed does (src/address.ts).
 */
export async function getPostAt(db: Db, raw: string, viewerId?: number): Promise<PostRow | null> {
  const ref = parseRef(raw)
  if (!ref) return null
  const { sql, arg } = refClause(ref, 2)
  const { rows } = await listPosts(db, { where: sql, args: [arg], limit: 1, viewerId })
  return rows[0] ?? null
}

/** The number of the post an address names, whatever its status (an unlike and a delete reach a hidden post too), or null. A number finds a public post only. */
export async function idAt(db: Db, raw: string): Promise<number | null> {
  const ref = parseRef(raw)
  if (!ref) return null
  const { sql, arg } = refClause(ref, 1)
  const row = await db.prepare(`SELECT p.id FROM posts p WHERE ${sql}`).bind(arg).first<{ id: number }>()
  return row?.id ?? null
}

/**
 * A post of `personId`'s that is not deleted, by an address from a request: for the routes only a post's person may use (change,
 * delete). By number it finds any of their own posts, unlisted too, and someone else's public one; someone else's unlisted post is
 * not found by number, as a deleted one is not. By unlisted address it finds the post whoever holds it.
 */
export async function postOf(db: Db, raw: string, personId: number): Promise<{ id: number; account_id: number; kind: string } | null> {
  const ref = parseRef(raw)
  if (!ref) return null
  const found =
    'id' in ref
      ? db.prepare(`SELECT id, account_id, kind FROM posts WHERE id = ?1 AND status <> 'deleted' AND (visibility = 'public' OR account_id = ?2)`).bind(ref.id, personId)
      : db.prepare(`SELECT id, account_id, kind FROM posts WHERE unlisted_key = ?1 AND status <> 'deleted'`).bind(ref.key)
  return (await found.first<{ id: number; account_id: number; kind: string }>()) ?? null
}

/** `limit` and `cursor` from a query string, or the error an agent can fix. */
export function paging(query: (name: string) => string | undefined): { limit: number; cursor?: number } {
  const rawLimit = query('limit')
  const rawCursor = query('cursor')
  let limit = DEFAULT_LIMIT
  if (rawLimit !== undefined) {
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) throw badPaging('limit', `limit must be a whole number from 1 to ${MAX_LIMIT}.`)
    limit = Math.min(Number(rawLimit), MAX_LIMIT)
  }
  let cursor: number | undefined
  if (rawCursor !== undefined && rawCursor !== '') {
    if (!/^\d{1,15}$/.test(rawCursor)) throw badPaging('cursor', 'cursor must be a next_cursor value from a previous response.')
    cursor = Number(rawCursor)
  }
  return { limit, cursor }
}

function badPaging(field: string, message: string) {
  return new ApiError(400, 'bad_paging', message, 'Drop the parameter to start from the newest, or pass next_cursor exactly as returned.', { field })
}

export async function personCounts(db: Db, personId: number) {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM follows f JOIN accounts x ON x.id = f.follower_id WHERE f.followee_id = ?1 AND x.status = 'active') AS followers,
              (SELECT COUNT(*) FROM follows f JOIN accounts x ON x.id = f.followee_id WHERE f.follower_id = ?1 AND x.status = 'active') AS following,
              (SELECT COUNT(*) FROM posts WHERE account_id = ?1 AND status = 'visible' AND reply_to IS NULL AND kind = 'artifact' AND visibility = 'public') AS posts`,
    )
    .bind(personId)
    .first<{ followers: number; following: number; posts: number }>()
  return row!
}

/** Take a post down the way its author does: its words, its link and its page go (the row, then the R2 object; see src/store.ts), the post row stays so replies keep a parent. Used by the author (API) and by the person on /me/posts. */
export async function removePost(env: Pick<Env, 'DB' | 'ARTIFACTS'>, id: number): Promise<void> {
  const db = env.DB
  const art = await db.prepare(`SELECT r2_key, thumb_key FROM artifacts WHERE post_id = ?`).bind(id).first<{ r2_key: string; thumb_key: string | null }>()
  const parent = art ? null : await db.prepare(`SELECT reply_to FROM posts WHERE id = ?`).bind(id).first<{ reply_to: number | null }>()
  await db.batch([
    db.prepare(`UPDATE posts SET status = 'deleted', body = '', title = CASE WHEN title IS NULL THEN NULL ELSE '' END, url = CASE WHEN url IS NULL THEN NULL ELSE '' END, link = NULL WHERE id = ?`).bind(id),
    db.prepare(`DELETE FROM artifacts WHERE post_id = ?`).bind(id),
  ])
  await dropObject(env.ARTIFACTS, art?.r2_key)
  await dropObject(env.ARTIFACTS, art?.thumb_key)
  // A reply that is gone no longer lifts the page it was under.
  await refreshStanding(db, [parent?.reply_to])
}

export type OwnPost = { id: number; kind: 'text' | 'link' | 'artifact'; title: string | null; body: string; reply_to: number | null; status: string; created_at: number; visibility: Visibility; unlisted_key: string | null }

/** A person's own posts and replies that are not deleted (hidden ones too: they may delete those), newest first, unlisted ones among them (this is where their person finds them). */
export async function personPosts(db: Db, personId: number, cursor: number | undefined, limit: number): Promise<Page<OwnPost>> {
  const args: unknown[] = [personId]
  let cursorClause = ''
  if (cursor !== undefined) {
    args.push(cursor)
    cursorClause = ` AND id < ?${args.length}`
  }
  args.push(limit + 1)
  const { results } = await db
    .prepare(
      `SELECT id, kind, title, body, reply_to, status, created_at, visibility, unlisted_key FROM posts
       WHERE account_id = ?1 AND status <> 'deleted'${cursorClause} ORDER BY id DESC LIMIT ?${args.length}`,
    )
    .bind(...args)
    .all<OwnPost>()
  const more = results.length > limit
  const rows = more ? results.slice(0, limit) : results
  return { rows, nextCursor: more ? String(rows[rows.length - 1]!.id) : null }
}
