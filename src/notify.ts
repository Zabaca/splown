/**
 * Activity: what other people did to a person's posts and account. A like, a reply or a follow by someone else is one
 * row in `notifications` (migration 0008) for the person it happened to; a person's own acts are never recorded. The
 * in-app activity page (src/activity.ts), the API (`GET /api/notifications`), the MCP tool and the web push (src/push.ts)
 * and the notification mail (src/notify-mail.ts) all read or follow from these rows, so what a person is told is the same wherever they look.
 *
 * Recording is done after the reply to the act has been sent (`announce`, through `later` in src/session.ts), so a like or a
 * reply is as fast as it was. The unique indexes make a repeat a no-op: unliking and liking again, or following again,
 * records nothing new and pushes nothing.
 */
import { addressable, addressValue, noticePostAddress, postAddress, type Visibility } from './address'
import type { Db } from './db'
import type { Origins } from './origins'
import { announcePush } from './push'
import type { AppContext } from './request'
import { later } from './session'
import { mailFollowers, mailNotice } from './notify-mail'
import { labelOf, verb, type NoticeKind } from './words'

export type { NoticeKind }

/** What happened, said by the act that made it. The recipient is worked out from the rows, never passed in. */
export type Act =
  | { kind: 'like'; actorId: number; postId: number }
  | { kind: 'reply'; replyId: number }
  | { kind: 'follow'; actorId: number; targetId: number }

export type Made = { id: number; recipientId: number; kind: NoticeKind }

/** Record an act for the person it happened to. Null when it is not a notification (one's own post, a repeat, a hidden post). */
export async function record(db: Db, act: Act, now: number): Promise<Made | null> {
  let statement
  switch (act.kind) {
    case 'like':
      statement = db
        .prepare(
          `INSERT OR IGNORE INTO notifications (recipient_id, actor_id, kind, post_id, created_at)
           SELECT p.account_id, ?1, 'like', p.id, ?3 FROM posts p JOIN accounts a ON a.id = p.account_id
           WHERE p.id = ?2 AND p.status = 'visible' AND a.status = 'active' AND p.account_id <> ?1`,
        )
        .bind(act.actorId, act.postId, now)
      break
    case 'reply':
      statement = db
        .prepare(
          `INSERT OR IGNORE INTO notifications (recipient_id, actor_id, kind, post_id, reply_id, created_at)
           SELECT parent.account_id, r.account_id, 'reply', parent.id, r.id, ?2
           FROM posts r JOIN posts parent ON parent.id = r.reply_to JOIN accounts a ON a.id = parent.account_id
           WHERE r.id = ?1 AND r.status = 'visible' AND parent.status = 'visible' AND a.status = 'active' AND parent.account_id <> r.account_id`,
        )
        .bind(act.replyId, now)
      break
    case 'follow':
      statement = db
        .prepare(
          `INSERT OR IGNORE INTO notifications (recipient_id, actor_id, kind, created_at)
           SELECT t.id, ?1, 'follow', ?3 FROM accounts t WHERE t.id = ?2 AND t.status = 'active' AND t.id <> ?1`,
        )
        .bind(act.actorId, act.targetId, now)
      break
  }
  const [result] = await db.batch([statement])
  if ((result?.meta?.changes ?? 0) !== 1) return null
  const id = Number(result!.meta!.last_row_id)
  const row = await db.prepare(`SELECT recipient_id FROM notifications WHERE id = ?`).bind(id).first<{ recipient_id: number }>()
  return row ? { id, recipientId: row.recipient_id, kind: act.kind } : null
}

/** A page was posted. It is not activity (no row, no push): its followers are told by mail alone (src/notify-mail.ts). */
export type Posted = { kind: 'post'; postId: number }

/**
 * Record an act, push it and mail it, after the reply has been sent: the one place a person is told about something.
 * Called by every route that likes, replies, follows or posts a page (the API, the web forms, and so the MCP tools,
 * which run the API). A like is activity and push; a reply and a follow are also mailed to the person they happened
 * to; a posted page is mailed to the author's followers and is nothing else. The mail never throws into the request.
 */
export function announce(c: AppContext, act: Act | Posted): Promise<void> {
  return later(c, async () => {
    if (act.kind === 'post') return mailFollowers(c, act.postId)
    const made = await record(c.env.DB, act, c.get('deps').now())
    if (!made) return
    try {
      await announcePush(c.env, c.get('deps'), made)
    } finally {
      // The mail goes whether or not a push service answered.
      if (made.kind !== 'like') await mailNotice(c, { id: made.id, kind: made.kind })
    }
  })
}

// ---- Reading ----------------------------------------------------------------------------------------------------------

export type NoticeRow = {
  id: number
  kind: NoticeKind
  post_id: number | null
  reply_id: number | null
  created_at: number
  read_at: number | null
  actor_handle: string
  actor_name: string
  post_title: string | null
  post_body: string | null
  post_is_reply: number | null
  reply_body: string | null
  /** How the post and the reply are addressed (src/address.ts): an unlisted page is linked by its unlisted address, never its number. */
  post_visibility: Visibility | null
  post_key: string | null
  reply_visibility: Visibility | null
  reply_key: string | null
}


/**
 * A person's notifications, newest first, cursor = the last id returned. A notice whose post was deleted or hidden, or
 * whose actor was suspended, is not shown (the row stays). `unreadOnly` lists only those not yet read.
 */
export async function listNotices(db: Db, personId: number, opts: { cursor?: number; limit: number; unreadOnly?: boolean }): Promise<{ rows: NoticeRow[]; nextCursor: string | null }> {
  const args: unknown[] = [personId]
  let more = ''
  if (opts.unreadOnly) more += ' AND n.read_at IS NULL'
  if (opts.cursor !== undefined) {
    args.push(opts.cursor)
    more += ` AND n.id < ?${args.length}`
  }
  args.push(opts.limit + 1)
  const { results } = await db
    .prepare(
      `SELECT n.id, n.kind, n.post_id, n.reply_id, n.created_at, n.read_at, a.handle AS actor_handle, a.name AS actor_name,
              p.title AS post_title, p.body AS post_body, p.reply_to IS NOT NULL AS post_is_reply, r.body AS reply_body,
              p.visibility AS post_visibility, p.unlisted_key AS post_key, r.visibility AS reply_visibility, r.unlisted_key AS reply_key
       FROM notifications n
       JOIN accounts a ON a.id = n.actor_id AND a.status = 'active'
       LEFT JOIN posts p ON p.id = n.post_id
       LEFT JOIN posts r ON r.id = n.reply_id
       WHERE n.recipient_id = ?1 AND (n.post_id IS NULL OR p.status = 'visible') AND (n.reply_id IS NULL OR r.status = 'visible')${more}
       ORDER BY n.id DESC LIMIT ?${args.length}`,
    )
    .bind(...args)
    .all<NoticeRow>()
  const hasMore = results.length > opts.limit
  const page = hasMore ? results.slice(0, opts.limit) : results
  // The cursor is of the page read; a notice whose post or reply cannot be addressed is left out of what is shown (see `addressable`).
  const rows = addressable(page, 'notices', (n) => [{ id: n.post_id, visibility: n.post_visibility, unlisted_key: n.post_key }, { id: n.reply_id, visibility: n.reply_visibility, unlisted_key: n.reply_key }])
  return { rows, nextCursor: hasMore ? String(page[page.length - 1]!.id) : null }
}

export async function unreadCount(db: Db, personId: number): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE recipient_id = ? AND read_at IS NULL`).bind(personId).first<{ n: number }>()
  return row?.n ?? 0
}

/** Mark notifications read: all of them, or those up to and including `upTo`. Returns how many changed. */
export async function markRead(db: Db, personId: number, now: number, upTo?: number): Promise<number> {
  const [result] = await db.batch([
    upTo === undefined
      ? db.prepare(`UPDATE notifications SET read_at = ? WHERE recipient_id = ? AND read_at IS NULL`).bind(now, personId)
      : db.prepare(`UPDATE notifications SET read_at = ? WHERE recipient_id = ? AND read_at IS NULL AND id <= ?`).bind(now, personId, upTo),
  ])
  return result?.meta?.changes ?? 0
}

/** One notification as the API shows it. The post named is the recipient's own. */
export function presentNotice(row: NoticeRow, origins: Origins) {
  const label = labelOf(row)
  const address = noticePostAddress(row)
  const notice: Record<string, unknown> = {
    id: row.id,
    type: row.kind,
    created_at: new Date(row.created_at).toISOString(),
    read: row.read_at !== null,
    actor: { handle: row.actor_handle, name: row.actor_name, profile_url: `${origins.app}/@${row.actor_handle}` },
    summary: `@${row.actor_handle} ${verb(row)}${row.kind === 'follow' || !label ? '' : ` "${label}"`}`,
  }
  if (address !== null) notice.post = { id: addressValue(address), ...(row.post_title ? { title: row.post_title } : {}), page_url: `${origins.app}/p/${address}` }
  if (row.reply_id !== null) notice.reply = { id: addressValue(postAddress({ id: row.reply_id, visibility: row.reply_visibility ?? 'public', unlisted_key: row.reply_key })), text: row.reply_body ?? '', page_url: `${origins.app}/p/${address}` }
  if (row.kind === 'follow') notice.url = `${origins.app}/@${row.actor_handle}`
  else notice.url = `${origins.app}/p/${address}`
  return notice
}
