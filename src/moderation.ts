/**
 * Moderation (docs/adr/0016): a report reaches the operator, and the operator hides and restores posts from a page of
 * their own, `/moderation`, never with SQL on the live database.
 *
 * The operator is one person: whoever is signed in to the account whose confirmed address is `OPERATOR_EMAIL`
 * (wrangler.jsonc). A session is only ever made by opening a link mailed to that address, so being the operator means
 * holding that inbox; no key, API route or MCP tool can do any of this. With the variable unset there is no operator:
 * the page is not found for everyone and no alert is sent. To anyone else who is signed in the page is not found.
 *
 * What the page can do is small on purpose. Hide turns a visible post's status to 'hidden' (every list, the post page
 * and the artifact host already leave such a post out); restore turns it back to 'visible', and only a post this page
 * hid; dismiss closes a post's open reports and leaves the post alone. Each is one batch whose first statement writes
 * the record (`moderation_log`: what, why, who, when) on the same condition the change needs, and the change is
 * guarded by that record, so there is never one without the other. Nothing here deletes: no row, no stored page.
 *
 * The alert is one plain mail to the operator when a report is stored, at most one an hour, saying only how many
 * reports wait and where to read them: nothing a reporter or a poster wrote is in it. It is sent after the reply
 * (`later`) and under a ceiling of its own (`mailReport`, src/limits.ts), so a flood of reports cannot spend the
 * sign-in mail and a flood of notifications cannot silence a report.
 */
import { Hono } from 'hono'
import type { Me } from './account'
import { parseRef, postAddress, type Ref, type Visibility } from './address'
import type { Db, Deps, Env } from './db'
import { ApiError, invalid } from './errors'
import { ago, html, Raw } from './html'
import { enforce } from './limits'
import { parseEmail, reportMail, trySend } from './mail'
import { multiplierOf, originsFor, readForm, type AppContext } from './request'
import { act, asViewer, button, goto, guarded, later, listShell, privatePage, shell, signedIn, toLogin } from './session'
import { refreshStanding } from './standing'
import { SIZES, str } from './validate'
import { snippet } from './words'

export const moderation = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

// ---- The operator -----------------------------------------------------------------------------------------------------

/** The operator's address, or null when none is set (or what is set is not an address): then nobody is the operator. */
export const operatorEmail = (env: Pick<Env, 'OPERATOR_EMAIL'>): string | null => parseEmail(env.OPERATOR_EMAIL)

/** Whether this signed-in person is the operator: their account's confirmed address is the one configured. */
export function isOperator(env: Pick<Env, 'OPERATOR_EMAIL'>, who: Pick<Me, 'email'> | null): boolean {
  const operator = operatorEmail(env)
  return operator !== null && who !== null && who.email === operator
}

// ---- The alert --------------------------------------------------------------------------------------------------------

/** At most one alert mail in this long; a report inside it is on the page and in the next mail's count. */
export const ALERT_EVERY_MS = 3_600_000
const ALERT_KEY = 'report_alert_at'

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10)

async function count(db: Db, now: number, outcome: string): Promise<void> {
  await db
    .prepare(`INSERT INTO daily_totals (day, name, count) VALUES (?1, ?2, 1) ON CONFLICT (day, name) DO UPDATE SET count = count + 1`)
    .bind(dayOf(now), `mail.report.${outcome}`)
    .run()
}

/** Whether the day's ceiling on alert mail still has room: looking only (`peek`), or counting one. */
async function room(c: AppContext, now: number, peek: boolean): Promise<boolean> {
  try {
    await enforce(c.env.DB, now, multiplierOf(c), {}, ['mailReport'], { peek })
    return true
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) return false
    throw error
  }
}

/**
 * A report was just stored: tell the operator by mail, after the reply. Never throws into the request and never
 * changes what the reporter is told. In order: the ceiling is looked at, the hour is claimed (a compare-and-swap on
 * one `meta` row, so two reports at once send one mail), the ceiling is counted, the mail is sent. A mail that does
 * not go gives the hour back, so the next report tries again; the day's ceiling bounds how often.
 */
export function alertOperator(c: AppContext): Promise<void> {
  const to = operatorEmail(c.env)
  if (to === null) return Promise.resolve()
  return later(c, async () => {
    try {
      const db = c.env.DB
      const now = c.get('deps').now()
      if (!(await room(c, now, true))) return await count(db, now, 'ceiling')
      const before = await db.prepare(`SELECT value FROM meta WHERE key = ?`).bind(ALERT_KEY).first<{ value: string }>()
      const mark = String(now)
      const [claimed] = await db.batch([
        db
          .prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) <= ?3`)
          .bind(ALERT_KEY, mark, now - ALERT_EVERY_MS),
      ])
      if ((claimed?.meta?.changes ?? 0) !== 1) return await count(db, now, 'collapsed')
      const release = () =>
        before
          ? db.prepare(`UPDATE meta SET value = ?1 WHERE key = ?2 AND value = ?3`).bind(before.value, ALERT_KEY, mark).run()
          : db.prepare(`DELETE FROM meta WHERE key = ?1 AND value = ?2`).bind(ALERT_KEY, mark).run()
      if (!(await room(c, now, false))) {
        await release()
        return await count(db, now, 'ceiling')
      }
      const waiting = await db.prepare(`SELECT COUNT(*) AS reports, COUNT(DISTINCT post_id) AS posts FROM reports WHERE handled_at IS NULL`).first<{ reports: number; posts: number }>()
      const sent = await trySend(c.env, to, reportMail(originsFor(c).app, waiting?.reports ?? 1, waiting?.posts ?? 1))
      if (!sent.ok) await release()
      await count(db, now, sent.ok ? 'sent' : 'refused')
    } catch (error) {
      console.error('[splown mail] report alert failed', String((error as Error)?.message ?? error).slice(0, 200))
    }
  })
}

// ---- Hide, restore, dismiss -------------------------------------------------------------------------------------------

export const MODERATION_REASON_MAX = 500

/** The newest 'hide' or 'restore' in the record for the post `p.id`: 'hide' means this page hid it and may bring it back. */
const LAST_MOVE = `(SELECT x.action FROM moderation_log x WHERE x.post_id = p.id AND x.action IN ('hide', 'restore') ORDER BY x.id DESC LIMIT 1)`

const changed = (item: { meta?: { changes?: number } } | undefined) => (item?.meta?.changes ?? 0) === 1

/**
 * Hide a visible post, keeping why. False when the post is not there or not visible (already hidden, or deleted by its
 * person): then nothing is written. The post's open reports are closed with it, since hiding is the answer to them.
 */
export async function hidePost(db: Db, postId: number, operatorId: number, reason: string, now: number): Promise<boolean> {
  const [logged] = await db.batch([
    db
      .prepare(`INSERT INTO moderation_log (post_id, action, reason, account_id, created_at) SELECT p.id, 'hide', ?2, ?3, ?4 FROM posts p WHERE p.id = ?1 AND p.status = 'visible'`)
      .bind(postId, reason, operatorId, now),
    // Guarded by the record just written: the newest move for this post is a hide.
    db.prepare(`UPDATE posts AS p SET status = 'hidden' WHERE p.id = ?1 AND p.status = 'visible' AND ${LAST_MOVE} = 'hide'`).bind(postId),
    // Only with this request's own record: the newest row for the post is the hide just written. A second hide of a
    // post that is already hidden writes no record, so it must not close a report that landed in between.
    db
      .prepare(
        `UPDATE reports SET handled_at = ?2 WHERE post_id = ?1 AND handled_at IS NULL
           AND EXISTS (SELECT 1 FROM moderation_log m WHERE m.post_id = ?1 AND m.action = 'hide' AND m.created_at = ?2 AND m.account_id = ?3
                         AND m.id = (SELECT MAX(x.id) FROM moderation_log x WHERE x.post_id = ?1))`,
      )
      .bind(postId, now, operatorId),
  ])
  if (!changed(logged)) return false
  await afterMove(db, postId)
  return true
}

/** Bring back a post this page hid, keeping why. False when it is not hidden, or was hidden some other way: then nothing is written. */
export async function restorePost(db: Db, postId: number, operatorId: number, reason: string, now: number): Promise<boolean> {
  const [logged, shown] = await db.batch([
    db
      .prepare(
        `INSERT INTO moderation_log (post_id, action, reason, account_id, created_at)
         SELECT p.id, 'restore', ?2, ?3, ?4 FROM posts p WHERE p.id = ?1 AND p.status = 'hidden' AND ${LAST_MOVE} = 'hide'`,
      )
      .bind(postId, reason, operatorId, now),
    // Guarded by the record just written: the newest move for this post is now a restore.
    db.prepare(`UPDATE posts AS p SET status = 'visible' WHERE p.id = ?1 AND p.status = 'hidden' AND ${LAST_MOVE} = 'restore'`).bind(postId),
  ])
  if (!changed(logged) || !changed(shown)) return false
  await afterMove(db, postId)
  return true
}

/** Close a post's open reports and leave the post as it is, keeping why. False when it has none open. */
export async function dismissReports(db: Db, postId: number, operatorId: number, reason: string, now: number): Promise<boolean> {
  const [logged] = await db.batch([
    db
      .prepare(
        `INSERT INTO moderation_log (post_id, action, reason, account_id, created_at)
         SELECT ?1, 'dismiss', ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM reports WHERE post_id = ?1 AND handled_at IS NULL)`,
      )
      .bind(postId, reason, operatorId, now),
    // With none open the record above was not written and this closes nothing.
    db.prepare(`UPDATE reports SET handled_at = ?2 WHERE post_id = ?1 AND handled_at IS NULL`).bind(postId, now),
  ])
  return changed(logged)
}

/** A reply that came or went changes the standing of the page it is under; a page that came back takes its own again. */
async function afterMove(db: Db, postId: number): Promise<void> {
  const row = await db.prepare(`SELECT reply_to FROM posts WHERE id = ?`).bind(postId).first<{ reply_to: number | null }>()
  await refreshStanding(db, [postId, row?.reply_to])
}

// ---- Reading ----------------------------------------------------------------------------------------------------------

const QUEUE = 30
const REASONS_SHOWN = 5
const HIDDEN_SHOWN = 50
const RECORD_SHOWN = 30

type Subject = { id: number; title: string | null; body: string; reply_to: number | null; status: string; handle: string; visibility: Visibility; unlisted_key: string | null }
type Reported = Subject & { open: number; newest: number }
type OpenReport = { post_id: number; reason: string; created_at: number; reporter: string | null }
type Hidden = Subject & { reason: string; hidden_at: number }
type Entry = { post_id: number; action: 'hide' | 'restore' | 'dismiss'; reason: string; created_at: number; handle: string; title: string | null; body: string; visibility: Visibility }

const SUBJECT = `p.id, p.title, p.body, p.reply_to, p.status, a.handle, p.visibility, p.unlisted_key`

async function read(db: Db) {
  const [reported, reports, hidden, record, counts] = await db.batch([
    db.prepare(
      `SELECT ${SUBJECT}, o.open, o.newest FROM (SELECT post_id, COUNT(*) AS open, MAX(created_at) AS newest FROM reports WHERE handled_at IS NULL GROUP BY post_id) o
       JOIN posts p ON p.id = o.post_id JOIN accounts a ON a.id = p.account_id ORDER BY o.newest DESC, p.id DESC LIMIT ${QUEUE}`,
    ),
    // The newest few reasons of each post in the queue. A reporter is named when they were signed in or used a key.
    db.prepare(
      `SELECT r.post_id, r.reason, r.created_at, ra.handle AS reporter FROM reports r LEFT JOIN accounts ra ON ra.id = r.account_id
       WHERE r.handled_at IS NULL AND (SELECT COUNT(*) FROM reports n WHERE n.post_id = r.post_id AND n.handled_at IS NULL AND n.id > r.id) < ${REASONS_SHOWN}
       ORDER BY r.id DESC LIMIT ${QUEUE * REASONS_SHOWN}`,
    ),
    db.prepare(
      `SELECT ${SUBJECT}, m.reason, m.created_at AS hidden_at FROM moderation_log m JOIN posts p ON p.id = m.post_id JOIN accounts a ON a.id = p.account_id
       WHERE m.action = 'hide' AND p.status = 'hidden' AND m.id = (SELECT MAX(x.id) FROM moderation_log x WHERE x.post_id = m.post_id AND x.action IN ('hide', 'restore'))
       ORDER BY m.id DESC LIMIT ${HIDDEN_SHOWN}`,
    ),
    db.prepare(
      `SELECT m.post_id, m.action, m.reason, m.created_at, a.handle, p.title, p.body, p.visibility FROM moderation_log m JOIN posts p ON p.id = m.post_id JOIN accounts a ON a.id = p.account_id
       ORDER BY m.id DESC LIMIT ${RECORD_SHOWN}`,
    ),
    db.prepare(`SELECT COUNT(*) AS reports, COUNT(DISTINCT post_id) AS posts FROM reports WHERE handled_at IS NULL`),
  ])
  return {
    reported: (reported?.results ?? []) as Reported[],
    reports: (reports?.results ?? []) as OpenReport[],
    hidden: (hidden?.results ?? []) as Hidden[],
    record: (record?.results ?? []) as Entry[],
    waiting: ((counts?.results ?? [])[0] ?? { reports: 0, posts: 0 }) as { reports: number; posts: number },
  }
}

// ---- The page ---------------------------------------------------------------------------------------------------------

const FLASH: Record<string, string> = {
  hidden: 'Hidden. Nobody but its author sees it listed now, and it can be restored below.',
  restored: 'Restored. The post is visible again.',
  dismissed: 'Closed. The post stays up and its reports are off the list.',
  unchanged: 'Nothing changed: that post is not there, or it was already dealt with.',
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** What a post is called on this page: its kind and number, then its title or the start of its words. Escaped where it is used. */
const named = (p: { id: number; title: string | null; body: string }) => snippet(p.title || p.body, 90) || '(no words)'
const kindOf = (p: { reply_to: number | null }) => (p.reply_to === null ? 'Page' : 'Reply')
/** "Page 12" for a public post; an unlisted one is not named by its number on a page that links it by its unlisted address, and says so (ADR 0018). */
const nameOf = (p: Subject) => (p.visibility === 'unlisted' ? `${kindOf(p)} (unlisted)` : `${kindOf(p)} ${p.id}`)

const reasonField = (id: string, label: string) => html`<label for="${id}">${label}</label>
<input id="${id}" name="reason" required minlength="3" maxlength="${MODERATION_REASON_MAX}" autocomplete="off">`

function reportedCard(p: Reported, reports: OpenReport[], now: number): Raw {
  const mine = reports.filter((r) => r.post_id === p.id)
  const visible = p.status === 'visible'
  return html`<article class="rowcard">
<div class="byline"><div class="who"><strong>${visible ? html`<a href="/p/${postAddress(p)}">${named(p)}</a>` : named(p)}</strong><span>${nameOf(p)} by @${p.handle}${visible ? '' : p.status === 'hidden' ? ' · hidden' : ' · deleted by its author'}</span></div>
${p.visibility === 'unlisted' ? html`<span class="chip">Unlisted</span>` : ''}<span class="chip warn">${plural(p.open, 'report', 'reports')}</span></div>
${mine.map((r) => html`<p class="quote">${r.reason}<br><span class="meta">${r.reporter ? html`@${r.reporter}` : 'A visitor'}, ${ago(r.created_at, now)}</span></p>`)}
${p.open > mine.length ? html`<p class="meta">And ${plural(p.open - mine.length, 'older report', 'older reports')}.</p>` : ''}
${visible
  ? html`<form class="stack" method="post" action="/moderation/posts/${postAddress(p)}/hide">
${reasonField(`hide-${p.id}`, 'Why hide it? (kept in the record)')}
<button type="submit" class="danger">Hide this post</button>
</form>`
  : ''}
<div class="actions">${button(`/moderation/posts/${postAddress(p)}/dismiss`, visible ? 'Keep it up and close the reports' : 'Close the reports')}</div>
</article>`
}

const hiddenRow = (p: Hidden, now: number) => html`<article class="rowcard">
<div class="byline"><div class="who"><strong>${named(p)}</strong><span>${nameOf(p)} by @${p.handle} · hidden ${ago(p.hidden_at, now)}</span></div><span class="chip warn">Hidden</span></div>
<p class="quote">${p.reason}</p>
<form class="stack" method="post" action="/moderation/posts/${postAddress(p)}/restore">
${reasonField(`restore-${p.id}`, 'Why restore it? (kept in the record)')}
<button type="submit" class="secondary">Restore this post</button>
</form>
</article>`

const DID = { hide: 'Hid', restore: 'Restored', dismiss: 'Closed the reports on' } as const

const entryRow = (e: Entry, now: number) =>
  html`<div class="row"><div class="what"><span class="meta">${DID[e.action]} ${e.visibility === 'unlisted' ? 'an unlisted post' : `post ${e.post_id}`} by @${e.handle} · ${ago(e.created_at, now)}</span><br>${snippet(e.title || e.body, 90) || '(no words)'}${e.reason ? html`<br><span class="meta">Why: ${e.reason}</span>` : ''}</div></div>`

/** What anyone but the operator gets, in the words of every other page that is not there. */
const notHere = (c: AppContext, who: Me) =>
  privatePage(c, shell('Not found', html`<h1>Not found</h1><p class="lede">That page does not exist, or the post was removed.</p><p><a class="btn" href="/">Back to splown</a></p>`, asViewer(who)), 404)

moderation.get('/moderation', guarded(async (c) => {
  const who = await signedIn(c)
  // The mail's link is opened signed out as often as not: sign in first, as every page of a person's own does.
  if (!who) return toLogin()
  if (!isOperator(c.env, who)) return notHere(c, who)
  const now = c.get('deps').now()
  const { reported, reports, hidden, record, waiting } = await read(c.env.DB)
  const flash = FLASH[c.req.query('done') ?? '']
  return privatePage(
    c,
    listShell(
      'Moderation',
      html`<p class="crumb"><a href="/me">Your account</a></p>
<h1>Moderation</h1>
<p class="lede">Reports people sent, and the posts you have hidden. Hiding takes a post off every page and stops its page being served, and deletes nothing: it can be restored here.</p>
${flash ? html`<p class="flash" role="status">${flash}</p>` : ''}
<div class="sechead" id="reported"><div><h2>Reported</h2><p class="lede">${waiting.reports ? `${plural(waiting.reports, 'report', 'reports')} on ${plural(waiting.posts, 'post', 'posts')}, newest first.` : 'Nothing is waiting.'}</p></div></div>
${reported.length ? reported.map((p) => reportedCard(p, reports, now)) : html`<div class="empty"><strong>No open reports.</strong>When someone reports a post you get an email, and it shows up here.</div>`}
${waiting.posts > reported.length ? html`<p class="meta">Showing the ${reported.length} posts reported most recently. The rest show as these are dealt with.</p>` : ''}
<div class="sechead" id="hide"><div><h2>Hide a post</h2><p class="lede">One that nobody reported. Its number is the end of its address: splown.com/p/12 is post 12. An unlisted page is named by its unlisted address, the long end of its link.</p></div></div>
<div class="panel">
<form class="stack" method="post" action="/moderation/hide">
<label for="hide-post">Post number or address</label>
<input id="hide-post" name="post" required maxlength="200" inputmode="url" autocomplete="off" placeholder="12">
${reasonField('hide-reason', 'Why hide it? (kept in the record)')}
<button type="submit" class="danger">Hide this post</button>
</form>
</div>
<div class="sechead" id="hidden"><div><h2>Hidden</h2><p class="lede">Posts hidden here, with why. Their authors see them marked "hidden by us" on their own list.</p></div></div>
${hidden.length ? hidden.map((p) => hiddenRow(p, now)) : html`<div class="empty"><strong>Nothing is hidden.</strong></div>`}
<div class="sechead" id="record"><div><h2>Record</h2><p class="lede">The last ${RECORD_SHOWN} things done here.</p></div></div>
${record.length ? record.map((e) => entryRow(e, now)) : html`<div class="empty"><strong>Nothing yet.</strong></div>`}`,
      asViewer(who),
    ),
  )
}))

// ---- The buttons ------------------------------------------------------------------------------------------------------

/** The shared start of every POST here: our own form, a session, the write limit (`act`), and then the operator, or the page is not found. */
const operatorAct = (run: (c: AppContext, who: Me, form: URLSearchParams) => Promise<Response>) =>
  guarded((c) =>
    act(c, async (who) => {
      if (!isOperator(c.env, who)) return notHere(c, who)
      return run(c, who, await readForm(c, SIZES.smallBody))
    }),
  )

const reasonOf = (form: URLSearchParams, required: boolean) =>
  str({ reason: form.get('reason') ?? undefined }, 'reason', { required, min: 3, max: MODERATION_REASON_MAX, hint: `Say briefly why (3 to ${MODERATION_REASON_MAX} characters). It is kept with the record.` }) ?? ''

/** A post id from a path or a typed field: a number, or an address that ends in /p/<number>. Null when it is neither. */
export function postNumber(input: string | null | undefined): number | null {
  const found = /^(?:\S*\/p\/)?(\d{1,15})\/?$/.exec((input ?? '').trim())
  return found && Number(found[1]) >= 1 ? Number(found[1]) : null
}

/** What a typed field or a path names: a post number, an unlisted address, or a link ending in either (`/p/12`, `https://splown.com/p/<address>/`). Null when it is none of them. */
export function postTarget(input: string | null | undefined): Ref | null {
  const found = /^(?:\S*\/p\/)?([A-Za-z0-9_-]{1,22})\/?$/.exec((input ?? '').trim())
  return found ? parseRef(found[1]!) : null
}

/**
 * The number of the post the operator named. Unlike a reader, the operator may name any post by its number, an unlisted one too: the
 * routes here are behind `isOperator`, and hide and restore change only `status` and leave `visibility` as it is (ADR 0016, ADR 0018).
 */
async function targetId(db: Db, input: string | null | undefined): Promise<number | null> {
  const ref = postTarget(input)
  if (!ref) return null
  if ('id' in ref) return ref.id
  const row = await db.prepare(`SELECT id FROM posts WHERE unlisted_key = ?`).bind(ref.key).first<{ id: number }>()
  // An address that finds no post is, like a number that finds none, a post that is not there ("unchanged"), not a malformed field: 0 is no post's number.
  return row?.id ?? 0
}

const done = (what: string, at: string) => goto(`/moderation?done=${what}#${at}`)

moderation.post('/moderation/hide', operatorAct(async (c, who, form) => {
  const id = await targetId(c.env.DB, form.get('post'))
  if (id === null) throw invalid('post', 'must be a post number or the address of a post.', 'Type the number at the end of the post\'s address, for example 12, or paste an unlisted address.')
  const reason = reasonOf(form, true)
  return done((await hidePost(c.env.DB, id, who.id, reason, c.get('deps').now())) ? 'hidden' : 'unchanged', 'hidden')
}))

moderation.post('/moderation/posts/:id/hide', operatorAct(async (c, who, form) => {
  const id = await targetId(c.env.DB, c.req.param('id'))
  const reason = reasonOf(form, true)
  return done(id !== null && (await hidePost(c.env.DB, id, who.id, reason, c.get('deps').now())) ? 'hidden' : 'unchanged', 'hidden')
}))

moderation.post('/moderation/posts/:id/restore', operatorAct(async (c, who, form) => {
  const id = await targetId(c.env.DB, c.req.param('id'))
  const reason = reasonOf(form, true)
  return done(id !== null && (await restorePost(c.env.DB, id, who.id, reason, c.get('deps').now())) ? 'restored' : 'unchanged', 'hidden')
}))

moderation.post('/moderation/posts/:id/dismiss', operatorAct(async (c, who, form) => {
  const id = await targetId(c.env.DB, c.req.param('id'))
  const reason = reasonOf(form, false)
  return done(id !== null && (await dismissReports(c.env.DB, id, who.id, reason, c.get('deps').now())) ? 'dismissed' : 'unchanged', 'reported')
}))
