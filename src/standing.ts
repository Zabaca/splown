/**
 * Keeping a page's stored standing true (docs/adr/0012). `posts.standing` is the one stored number splown derives from
 * other rows, so it is never incremented: `refreshStanding` counts the live rows again and writes the result. Every
 * act that changes an input calls it for the page it touched (a page posted, a like or unlike, a reply or a reply
 * removed, a cover change, a merge, a showing count reaching a mark), so a missed call is healed by the next act on
 * that page. A page with no standing yet is read as its posting hour.
 *
 * It never throws: the act it follows has already happened, and a stale standing is a slightly wrong place on Home.
 */
import type { Db } from './db'
import { standingOf } from './ranking'

type Inputs = { id: number; created_at: number; likes: number; replies: number; cover: number; first: number; shown: number; opened: number }

// Likes and replies count when they are another person's and that person has confirmed an address. A page's hour is when it became public
// (`public_at`, set by the first change from unlisted to public) and otherwise when it was posted; an unlisted page is not another's
// first, so the first-page lift goes to a person's first public page (ADR 0018).
const INPUTS = `
  SELECT p.id, COALESCE(p.public_at, p.created_at) AS created_at,
    (SELECT COUNT(*) FROM likes l JOIN accounts x ON x.id = l.account_id
      WHERE l.post_id = p.id AND l.account_id <> p.account_id AND x.email IS NOT NULL AND x.status = 'active') AS likes,
    (SELECT COUNT(*) FROM posts r JOIN accounts x ON x.id = r.account_id
      WHERE r.reply_to = p.id AND r.status = 'visible' AND r.account_id <> p.account_id AND x.email IS NOT NULL AND x.status = 'active') AS replies,
    COALESCE((SELECT art.thumb_key IS NOT NULL OR art.thumb_param = 1 FROM artifacts art WHERE art.post_id = p.id), 0) AS cover,
    NOT EXISTS (SELECT 1 FROM posts f WHERE f.account_id = p.account_id AND f.reply_to IS NULL AND f.kind = 'artifact' AND f.visibility = 'public'
      AND (COALESCE(f.public_at, f.created_at) < COALESCE(p.public_at, p.created_at) OR (COALESCE(f.public_at, f.created_at) = COALESCE(p.public_at, p.created_at) AND f.id < p.id))) AS first,
    COALESCE(t.shown, 0) AS shown, COALESCE(t.opened, 0) AS opened
  FROM posts p LEFT JOIN post_totals t ON t.post_id = p.id
  WHERE p.reply_to IS NULL AND p.kind = 'artifact' AND p.status <> 'deleted'`

async function write(db: Db, rows: Inputs[]): Promise<void> {
  if (!rows.length) return
  await db.batch(
    rows.map((r) =>
      db
        .prepare(`UPDATE posts SET standing = ? WHERE id = ?`)
        .bind(standingOf({ createdAt: r.created_at, likes: r.likes, replies: r.replies, cover: r.cover === 1, first: r.first === 1, shown: r.shown, opened: r.opened }), r.id),
    ),
  )
}

/** Recompute the standing of these pages from the live rows. An id that is a reply, deleted or unknown is skipped. */
export async function refreshStanding(db: Db, ids: Array<number | null | undefined>): Promise<void> {
  const wanted = [...new Set(ids.filter((id): id is number => typeof id === 'number'))]
  if (!wanted.length) return
  try {
    const { results } = await db.prepare(`${INPUTS} AND p.id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(wanted)).all<Inputs>()
    await write(db, results)
  } catch (error) {
    console.error('[splown] standing not refreshed', String((error as Error)?.message ?? error).slice(0, 200))
  }
}

/** The same for a person's newest pages (after a merge moved pages and likes onto them). */
export async function refreshStandingOf(db: Db, personId: number, limit = 100): Promise<void> {
  try {
    const { results } = await db.prepare(`${INPUTS} AND p.account_id = ?1 ORDER BY p.id DESC LIMIT ?2`).bind(personId, limit).all<Inputs>()
    await write(db, results)
  } catch (error) {
    console.error('[splown] standing not refreshed', String((error as Error)?.message ?? error).slice(0, 200))
  }
}
