/**
 * The Home feed's reads and the record of reading (docs/adr/0012).
 *
 * Reading Home is two steps. First the window: the 200 highest standings in one index walk (and, for a signed-in
 * person, the newest few pages of each person they follow), as a few numbers per page and never a whole post. The pure
 * `rankHome` (src/ranking.ts) orders it. Then only the posts of the screen asked for are read in full, through the same
 * `listPosts` every other list uses. Home does not page by post id: a later screen is asked for with a mark of the pages
 * already sent (`homeFeed`).
 *
 * Recording is "push, not poll" (CLAUDE.md): the server already knows which cards it sent and which page was opened,
 * so it writes that itself after the reply has gone (`later`), in one batch. No page, script or agent reports back.
 * What is written:
 *   - `post_totals`: per page, showings on Home and opens from Home, by anyone but its author;
 *   - `reading`: per signed-in person and page, showings on their Home and whether they opened it (the reading record);
 *   - `daily_totals`: per day, feed views and opens, with no record of who.
 * A visitor adds to the totals only. An agent's API read adds to nothing. A crawler or a prefetch adds to nothing.
 */
import { b64url, bytesOf } from './base64url'
import type { Db } from './db'
import { postAddress } from './address'
import { LISTED, listPosts, type PostRow } from './posts'
import { isShowingMark, rankHome, WINDOW, type Candidate, type Reader } from './ranking'
import type { AppContext } from './request'
import { originsFor } from './request'
import { later } from './session'
import { refreshStanding } from './standing'

const DAY = 86_400_000
/** How long a row of the reading record is kept after it was last touched. */
export const READING_DAYS = 90
/** For a person: the newest few pages of each of the first people they follow join the window, so a followed person's page can reach their Home from outside the top standings. */
const FOLLOWED_PEOPLE = 200
const FOLLOWED_NEWEST_EACH = 3
const LIKES_READ = 100
const FRIEND_LIKES_READ = 500
const FOLLOWS_READ = 2000

type WindowRow = { id: number; author_id: number; standing: number; shown: number; r_shown: number; r_opened: number; liked: number }

export const STANDING = `COALESCE(p.standing, p.created_at / 3600000.0)`
/**
 * The window's two sources. The first is one walk of the index posts_by_standing_public (public pages only, ADR 0018; the older
 * posts_by_standing stays for the Worker that was deployed before it): its ORDER BY is that index's
 * expression and its WHERE repeats the index's, and the index is named because SQLite otherwise takes posts_by_parent
 * (reply_to IS NULL) and sorts every page there is. The second starts from the people the reader follows and takes
 * each one's newest pages by posts_by_account, so it reads a few rows per followed person however many pages exist.
 */
export const TOP = { from: 'posts p INDEXED BY posts_by_standing_public', tail: `ORDER BY ${STANDING} DESC LIMIT ?2` }
export const FOLLOWED = {
  from: `(SELECT y.id FROM (SELECT followee_id FROM follows WHERE follower_id = ?1 LIMIT ${FOLLOWED_PEOPLE}) f
      JOIN posts y ON y.id IN (SELECT z.id FROM posts z INDEXED BY posts_by_account
        WHERE z.account_id = f.followee_id AND z.reply_to IS NULL AND z.kind = 'artifact' AND z.status = 'visible' AND z.visibility = 'public' ORDER BY z.id DESC LIMIT ${FOLLOWED_NEWEST_EACH})) n
    CROSS JOIN posts p ON p.id = n.id`,
  tail: 'LIMIT ?2',
}
export const windowSql = (source: { from: string; tail: string }) => `
  SELECT p.id, p.account_id AS author_id, ${STANDING} AS standing, COALESCE(t.shown, 0) AS shown,
    COALESCE(r.shown, 0) AS r_shown, r.opened_at IS NOT NULL AS r_opened,
    CASE WHEN ?1 IS NOT NULL AND EXISTS (SELECT 1 FROM likes m WHERE m.post_id = p.id AND m.account_id = ?1) THEN 1 ELSE 0 END AS liked
  FROM ${source.from}
  JOIN accounts a ON a.id = p.account_id
  LEFT JOIN post_totals t ON t.post_id = p.id
  LEFT JOIN reading r ON r.account_id = ?1 AND r.post_id = p.id
  WHERE p.reply_to IS NULL AND p.kind = 'artifact' AND p.status = 'visible' AND p.visibility = 'public' AND a.status = 'active'
  ${source.tail}`

/** The pages Home is ranked from, and what is known about the reader. One round trip to D1. */
async function windowFor(db: Db, viewerId: number | undefined, now: number): Promise<{ window: Candidate[]; reader: Reader | null }> {
  const top = db.prepare(windowSql(TOP)).bind(viewerId ?? null, WINDOW)
  const toCandidate = (r: WindowRow): Candidate => ({ id: r.id, authorId: r.author_id, standing: r.standing, shown: r.shown })
  if (viewerId === undefined) {
    const { results } = await top.all<WindowRow>()
    return { window: results.map(toCandidate), reader: null }
  }
  const [topRows, followedRows, follows, likedAuthors, friendLiked] = await db.batch([
    top,
    db.prepare(windowSql(FOLLOWED)).bind(viewerId, FOLLOWED_PEOPLE * FOLLOWED_NEWEST_EACH),
    db.prepare(`SELECT followee_id AS id FROM follows WHERE follower_id = ?1 LIMIT ?2`).bind(viewerId, FOLLOWS_READ),
    db
      .prepare(`SELECT DISTINCT p.account_id AS id FROM (SELECT post_id FROM likes WHERE account_id = ?1 ORDER BY created_at DESC LIMIT ?2) l JOIN posts p ON p.id = l.post_id`)
      .bind(viewerId, LIKES_READ),
    db
      .prepare(
        `SELECT DISTINCT l.post_id AS id FROM follows f JOIN likes l ON l.account_id = f.followee_id AND l.created_at > ?2
         WHERE f.follower_id = ?1 LIMIT ?3`,
      )
      .bind(viewerId, now - 7 * DAY, FRIEND_LIKES_READ),
  ])
  const rows = [...((topRows?.results ?? []) as WindowRow[]), ...((followedRows?.results ?? []) as WindowRow[])]
  const ids = (item: { results?: unknown[] } | undefined) => new Set(((item?.results ?? []) as Array<{ id: number }>).map((r) => r.id))
  const reader: Reader = {
    id: viewerId,
    followed: ids(follows),
    likedAuthors: ids(likedAuthors),
    friendLiked: ids(friendLiked),
    liked: new Set(rows.filter((r) => r.liked === 1).map((r) => r.id)),
    record: new Map(rows.filter((r) => r.r_shown > 0 || r.r_opened === 1).map((r) => [r.id, { shown: r.r_shown, opened: r.r_opened === 1 }])),
  }
  return { window: rows.map(toCandidate), reader }
}

export type HomePage = {
  rows: PostRow[]
  /** The mark the next screen is asked for with (`/?at=`, the API's `cursor`), or null at the end of Home. */
  next: string | null
}

/**
 * Where a screen of Home starts: the pages this visit was already sent, which are left out, and then a count to pass
 * over. A mark made here carries the first and no count. A plain number (a link from before marks, or one typed by
 * hand) is the count alone: a position in the order as it is now.
 */
export type HomeStart = { sent: readonly number[]; skip: number }

export const HOME_TOP: HomeStart = { sent: [], skip: 0 }

/**
 * The pages already sent, as a mark: `s`, then the ids in rising order, each as its distance from the one before in
 * base-128 (seven bits a byte, the high bit set on all but a number's last byte), as unpadded base64url. Ids in the
 * window sit close together, so a page costs one or two bytes: the last link of a full Home is a few hundred letters.
 */
export function markOf(sent: readonly number[]): string {
  const bytes: number[] = []
  let last = 0
  for (const id of [...new Set(sent)].sort((a, b) => a - b)) {
    let gap = id - last
    last = id
    while (gap >= 128) {
      bytes.push((gap % 128) | 128)
      gap = Math.floor(gap / 128)
    }
    bytes.push(gap)
  }
  return `s${b64url(new Uint8Array(bytes))}`
}

/**
 * `at` or `cursor` from a query string. Anything that is not a mark made by `markOf` or a whole number is the top:
 * the value only ever names pages to leave out of a list the reader may see anyway, so a wrong one is not an error.
 */
export function startOf(raw: string | undefined): HomeStart {
  if (raw === undefined) return HOME_TOP
  if (/^\d{1,6}$/.test(raw)) return { sent: [], skip: Number(raw) }
  if (!/^s[A-Za-z0-9_-]{1,2400}$/.test(raw)) return HOME_TOP
  const bytes = bytesOf(raw.slice(1))
  if (!bytes) return HOME_TOP
  const sent: number[] = []
  let last = 0
  let gap = 0
  let scale = 1
  for (const byte of bytes) {
    gap += (byte & 127) * scale
    if (byte & 128) {
      scale *= 128
      if (scale > 2 ** 42) return HOME_TOP
      continue
    }
    last += gap
    if (gap === 0 || !Number.isSafeInteger(last) || sent.length >= WINDOW) return HOME_TOP
    sent.push(last)
    gap = 0
    scale = 1
  }
  return scale === 1 ? { sent, skip: 0 } : HOME_TOP
}

/**
 * One screen of Home: for the person `viewerId`, or (none) the Home every visitor sees.
 *
 * Sending a screen and opening a card both change the order (showings count, an opened page sinks), so a later screen
 * is not "the next positions": it is the order as it is now with the pages this visit was already sent left out, and
 * the mark it returns names those and its own. Paging therefore never sends a page twice and reaches every page of the
 * window, whatever moved in between. Nothing is stored for it and nothing more is read.
 */
export async function homeFeed(db: Db, opts: { viewerId?: number; start: HomeStart; limit: number; now: number }): Promise<HomePage> {
  const sent = new Set(opts.start.sent)
  const before = sent.size + opts.start.skip
  if (before >= WINDOW) return { rows: [], next: null }
  const { window, reader } = await windowFor(db, opts.viewerId, opts.now)
  const rest = rankHome(window, reader).filter((id) => !sent.has(id))
  const ids = rest.slice(opts.start.skip, opts.start.skip + Math.min(opts.limit, WINDOW - before))
  if (!ids.length) return { rows: [], next: null }
  const { rows } = await listPosts(db, { where: `${LISTED} AND p.id IN (SELECT value FROM json_each(?2))`, args: [JSON.stringify(ids)], limit: ids.length, viewerId: opts.viewerId })
  const place = new Map(ids.map((id, i) => [id, i]))
  rows.sort((a, b) => place.get(a.id)! - place.get(b.id)!)
  const end = opts.start.skip + ids.length
  const more = end < rest.length && before + ids.length < WINDOW
  return { rows, next: more ? markOf([...sent, ...rest.slice(0, end)]) : null }
}

// ---- Recording ------------------------------------------------------------------------------------------------------

export type Feed = 'home' | 'latest' | 'following'

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10)

const countSql = `INSERT INTO daily_totals (day, name, count) VALUES (?1, ?2, 1) ON CONFLICT (day, name) DO UPDATE SET count = count + 1`

/** A request that is not a person looking: a crawler, a link preview, or a browser fetching ahead of a click. */
function notAReader(c: AppContext): boolean {
  if (/prefetch|prerender/i.test(`${c.req.header('sec-purpose') ?? ''} ${c.req.header('purpose') ?? ''}`)) return true
  return /bot\b|crawl|spider|slurp|preview|headless|facebookexternalhit|curl\/|wget\//i.test(c.req.header('user-agent') ?? '')
}

/**
 * A feed page was sent: count the view and, for Home, the showing of each card (never the viewer's own pages). After
 * the reply, in one batch. A signed-in person's showings also go to their reading record, and the same batch removes
 * their rows older than 90 days, so nothing needs a timer. A page whose showings reach a mark (50, 100, 200, ...)
 * has its standing recomputed, which is when its open rate is taken in.
 */
export function recordView(c: AppContext, feed: Feed, viewerId: number | undefined, rows: PostRow[], firstScreen: boolean): Promise<void> {
  if (notAReader(c)) return Promise.resolve()
  const db = c.env.DB
  const now = c.get('deps').now()
  return later(c, async () => {
    const statements = [db.prepare(countSql).bind(dayOf(now), `${feed}.view.${viewerId === undefined ? 'visitor' : 'person'}`)]
    const shown = feed === 'home' ? rows.filter((p) => p.author_id !== viewerId).map((p) => p.id) : []
    if (shown.length) {
      const list = JSON.stringify(shown)
      statements.unshift(
        db
          .prepare(
            `INSERT INTO post_totals (post_id, shown, opened) SELECT value, 1, 0 FROM json_each(?1) WHERE true
             ON CONFLICT (post_id) DO UPDATE SET shown = shown + 1 RETURNING post_id, shown`,
          )
          .bind(list),
      )
      if (viewerId !== undefined) {
        statements.push(
          db
            .prepare(
              `INSERT INTO reading (account_id, post_id, shown, touched_at) SELECT ?1, value, 1, ?3 FROM json_each(?2) WHERE true
               ON CONFLICT (account_id, post_id) DO UPDATE SET shown = shown + 1, touched_at = excluded.touched_at`,
            )
            .bind(viewerId, list, now),
        )
      }
    }
    if (feed === 'home' && viewerId !== undefined && firstScreen) {
      statements.push(db.prepare(`DELETE FROM reading WHERE account_id = ?1 AND touched_at < ?2`).bind(viewerId, now - READING_DAYS * DAY))
    }
    const results = await db.batch(statements)
    if (shown.length) {
      const marks = ((results[0]?.results ?? []) as Array<{ post_id: number; shown: number }>).filter((r) => isShowingMark(r.shown)).map((r) => r.post_id)
      await refreshStanding(db, marks)
    }
  })
}

/** Which feed a post was opened from, told by the address the browser came from (our own pages send it). */
function cameFrom(c: AppContext, address: string): Feed | 'other' | 'self' {
  const referer = c.req.header('referer')
  if (!referer) return 'other'
  let url: URL
  try {
    url = new URL(referer)
  } catch {
    return 'other'
  }
  if (url.origin !== originsFor(c).app && url.origin !== new URL(c.req.url).origin) return 'other'
  if (url.pathname === '/') return 'home'
  if (url.pathname === '/latest') return 'latest'
  if (url.pathname === '/following') return 'following'
  // Back on the post after liking or replying on it: the same open, not a new one.
  return url.pathname === `/p/${address}` ? 'self' : 'other'
}

/**
 * A page's post page was sent to someone other than its author: count the open for the day, add it to the page's
 * opens when it came from Home (so opens and showings are of the same thing), and note it in the reader's record
 * when they are signed in. After the reply, in one batch.
 */
export function recordOpen(c: AppContext, post: PostRow, viewerId: number | undefined): Promise<void> {
  if (post.kind !== 'artifact' || post.reply_to !== null || post.author_id === viewerId || notAReader(c)) return Promise.resolve()
  const from = cameFrom(c, postAddress(post))
  if (from === 'self') return Promise.resolve()
  const db = c.env.DB
  const now = c.get('deps').now()
  return later(c, async () => {
    const statements = [db.prepare(countSql).bind(dayOf(now), `open.${from}.${viewerId === undefined ? 'visitor' : 'person'}`)]
    if (from === 'home') {
      statements.push(db.prepare(`INSERT INTO post_totals (post_id, shown, opened) VALUES (?1, 0, 1) ON CONFLICT (post_id) DO UPDATE SET opened = opened + 1`).bind(post.id))
    }
    if (viewerId !== undefined) {
      statements.push(
        db
          .prepare(
            `INSERT INTO reading (account_id, post_id, shown, opened_at, touched_at) VALUES (?1, ?2, 0, ?3, ?3)
             ON CONFLICT (account_id, post_id) DO UPDATE SET opened_at = excluded.opened_at, touched_at = excluded.touched_at`,
          )
          .bind(viewerId, post.id, now),
      )
    }
    await db.batch(statements)
  })
}

// ---- A person's own record ------------------------------------------------------------------------------------------

/** How much is kept about a person's reading: pages Home showed them, and pages they opened. */
export async function readingSummary(db: Db, personId: number): Promise<{ pages: number; opened: number }> {
  const row = await db.prepare(`SELECT COUNT(*) AS pages, COUNT(opened_at) AS opened FROM reading WHERE account_id = ?`).bind(personId).first<{ pages: number; opened: number }>()
  return { pages: row?.pages ?? 0, opened: row?.opened ?? 0 }
}

/** Remove everything kept about a person's reading. The totals are not theirs and stay. */
export async function clearReading(db: Db, personId: number): Promise<void> {
  await db.prepare(`DELETE FROM reading WHERE account_id = ?`).bind(personId).run()
}
