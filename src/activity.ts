/**
 * /activity: what other people did to a signed-in person's posts and account (src/notify.ts), newest first and grouped
 * ("ada and 3 others liked your page"), and where they turn on notifications for their devices (src/push.ts). Viewing
 * the page marks everything read, so the bell's count goes to zero. Server-rendered; the one script it uses is
 * /app.js, for the "Turn on notifications" button, which needs the browser (a permission, a push subscription).
 *
 * Every POST goes through `assertOwnForm` (the Origin must be this app's), needs the session cookie, and counts the
 * write limit, like the other signed-in pages (src/session.ts). The JSON ones (`/activity/push`, `/activity/push/off`)
 * are called by /app.js with `fetch` and answer JSON, never a page.
 */
import { Hono } from 'hono'
import { type Me } from './account'
import { noticePostAddress } from './address'
import type { Deps, Env } from './db'
import { ApiError, invalid } from './errors'
import { ago, html, raw, Raw } from './html'
import { I, layout } from './layout'
import { listNotices, markRead, type NoticeRow } from './notify'
import { paging } from './posts'
import { addDevice, checkDevice, devicesOf, labelFor, MAX_DEVICES, MAX_ENDPOINT, removeDevice, removeEndpoint, saveSettings, sendTest, settingsOf, vapidKeyOf, type DeviceRow } from './push'
import { assertOwnForm, limit, personActor, readForm, readJson, type AppContext } from './request'
import { sha256Hex } from './crypto'
import { act, asViewer, button, goto, guarded, privatePage, signedIn, toLogin } from './session'
import { SIZES } from './validate'
import { labelOf, snippet, verb } from './words'

export const activity = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

const PAGE = 30

// ---- Grouping ---------------------------------------------------------------------------------------------------------

type Group = { key: string; rows: NoticeRow[]; unread: boolean }

/** Likes and replies group by the post they are about; follows group by the day. The group sits where its newest notification is. */
export function group(rows: NoticeRow[]): Group[] {
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const key = row.kind === 'follow' ? `follow:${new Date(row.created_at).toISOString().slice(0, 10)}` : `${row.kind}:${row.post_id}`
    const found = groups.get(key)
    if (found) {
      found.rows.push(row)
      found.unread ||= row.read_at === null
    } else groups.set(key, { key, rows: [row], unread: row.read_at === null })
  }
  return [...groups.values()]
}

const people = (rows: NoticeRow[]) => {
  const seen = new Map<string, string>()
  for (const r of rows) if (!seen.has(r.actor_handle)) seen.set(r.actor_handle, r.actor_name)
  const all = [...seen.entries()]
  const link = ([handle, name]: [string, string]) => html`<a href="/@${handle}">${name}</a>`
  if (all.length === 1) return link(all[0]!)
  if (all.length === 2) return html`${link(all[0]!)} and ${link(all[1]!)}`
  const others = all.length - 2
  return html`${link(all[0]!)}, ${link(all[1]!)} and ${others} ${others === 1 ? 'other' : 'others'}`
}

const GLYPH = { like: I.heart, reply: I.comment, follow: I.plus }

function groupRow(g: Group, now: number): Raw {
  const newest = g.rows[0]!
  const kind = newest.kind
  const label = labelOf(newest)
  const what = kind === 'follow' ? '' : html` <a href="/p/${noticePostAddress(newest)}">${label || 'a post'}</a>`
  const quote = kind === 'reply' && newest.reply_body ? html`<p class="quote">${snippet(newest.reply_body, 200)}</p>` : ''
  return html`<article class="note ${kind}${g.unread ? ' unread' : ''}"><span class="glyph">${GLYPH[kind]}</span>
<div><p class="says">${people(g.rows)} ${verb({ kind, post_is_reply: newest.post_is_reply })}${what}</p>${quote}</div>
<span class="when"><time datetime="${new Date(newest.created_at).toISOString()}">${ago(newest.created_at, now)}</time>${g.unread ? raw(' · new') : ''}</span></article>`
}

// ---- The page ---------------------------------------------------------------------------------------------------------

const FLASH: Record<string, string> = {
  saved: 'Saved.',
  tested: 'Sent a test notification to your devices.',
  untested: 'Nothing could be sent: this site has no devices of yours that took it. Turn notifications on for this device first.',
  removed: 'That device was removed.',
}

async function knownHashes(devices: DeviceRow[]): Promise<string> {
  return (await Promise.all(devices.map(async (d) => (await sha256Hex(d.endpoint)).slice(0, 16)))).join(',')
}

async function pushPanel(c: AppContext, who: Me, publicKey: string, now: number): Promise<Raw> {
  const [devices, settings] = await Promise.all([devicesOf(c.env.DB, who.id), settingsOf(c.env.DB, who.id)])
  const checked = (on: boolean) => (on ? raw(' checked') : '')
  return html`<section class="panel push" data-push data-key="${publicKey}" data-known="${await knownHashes(devices)}" aria-labelledby="push-title">
<h2 id="push-title">Notifications</h2>
<p class="meta" data-push-status role="status">Checking this device...</p>
<noscript><p class="meta">Turning on notifications needs JavaScript in your browser.</p></noscript>
<p class="notice" data-push-hint hidden></p>
<div class="actions"><button type="button" data-push-on hidden>${I.bell}Turn on notifications</button><button type="button" class="secondary" data-push-off hidden>Turn off on this device</button></div>
${devices.length
  ? html`<ul class="devices" aria-label="Devices that get notifications">${devices.map(
      (d) => html`<li><span>${d.label}<small>added ${ago(d.created_at, now)}${d.last_ok_at ? `, last delivered ${ago(d.last_ok_at, now)}` : ''}</small>${d.last_error ? html`<small class="bad">${d.last_error}</small>` : ''}</span>${button(`/activity/push/${d.id}/remove`, 'Remove', { cls: 'secondary sm' })}</li>`,
    )}</ul>
<div class="actions">${button('/activity/push/test', 'Send a test', { cls: 'secondary sm' })}</div>`
  : ''}
<form class="stack" method="post" action="/activity/settings" style="margin-top:18px">
<p class="legend">Send a notification to my devices when someone</p>
<label class="check" for="s-likes"><input id="s-likes" name="likes" type="checkbox" value="1"${checked(settings.likes)}><span>likes one of my posts</span></label>
<label class="check" for="s-replies"><input id="s-replies" name="replies" type="checkbox" value="1"${checked(settings.replies)}><span>replies to one of my posts</span></label>
<label class="check" for="s-follows"><input id="s-follows" name="follows" type="checkbox" value="1"${checked(settings.follows)}><span>follows me</span></label>
<p class="hint">At most one notification a minute for each of these, saying how many things happened. What is here always has everything.</p>
<button type="submit" class="secondary">Save</button>
</form>
</section>`
}

activity.get('/activity', guarded(async (c) => {
  const who = await signedIn(c)
  if (!who) return toLogin()
  const now = c.get('deps').now()
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const page = await listNotices(c.env.DB, who.id, { cursor, limit: Math.min(size, PAGE) })
  // Read first so what is new can be shown as new; then everything is read, and the bell is zero from here on.
  await markRead(c.env.DB, who.id, now)
  const publicKey = vapidKeyOf(c.env)?.publicKey
  const flash = FLASH[c.req.query('done') ?? '']
  const groups = group(page.rows)
  return privatePage(
    c,
    layout({
      title: 'Activity',
      noindex: true,
      nav: 'activity',
      viewer: { ...asViewer(who)!, unread: 0 },
      body: html`<h1>Activity</h1>
<p class="lede">Likes, replies and follows from other people.</p>
${flash ? html`<p class="flash" role="status">${flash}</p>` : ''}
${groups.length
  ? html`<div class="activity">${groups.map((g) => groupRow(g, now))}</div>`
  : html`<div class="empty"><strong>Nothing yet.</strong>When someone likes, replies to or follows you, it shows up here.</div>`}
${page.nextCursor ? html`<a class="more" href="/activity?cursor=${page.nextCursor}" rel="next">Older${I.older}</a>` : ''}
${publicKey ? await pushPanel(c, who, publicKey, now) : ''}`,
    }),
  )
}))

// ---- Settings and devices (plain forms) -------------------------------------------------------------------------------

activity.post('/activity/settings', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    await saveSettings(c.env.DB, who.id, { likes: form.get('likes') === '1', replies: form.get('replies') === '1', follows: form.get('follows') === '1' })
    return goto('/activity?done=saved')
  }),
))

activity.post('/activity/push/test', guarded((c) =>
  act(c, async (who) => {
    await limit(c, personActor(who), ['pushTest'])
    const { delivered } = await sendTest(c.env, c.get('deps'), who.id)
    return goto(`/activity?done=${delivered > 0 ? 'tested' : 'untested'}`)
  }),
))

activity.post('/activity/push/:id/remove', guarded((c) =>
  act(c, async (who) => {
    const id = c.req.param('id')!
    if (/^\d{1,15}$/.test(id)) await removeDevice(c.env.DB, who.id, Number(id))
    return goto('/activity?done=removed')
  }),
))

// ---- This browser, from /app.js (JSON) --------------------------------------------------------------------------------

/** The shared start of a POST that /app.js makes with `fetch`: our own page (Origin), a session, the write limit; the answer is JSON, never a page. */
async function jsonAct(c: AppContext, run: (who: Me) => Promise<Record<string, unknown>>): Promise<Response> {
  try {
    assertOwnForm(c)
    const who = await signedIn(c)
    if (!who) return c.json({ ok: false, error: { code: 'signed_out', message: 'You are signed out.', hint: 'Sign in again, then turn notifications on.' } }, 401)
    await limit(c, personActor(who), ['write'])
    return c.json({ ok: true, ...(await run(who)) }, 200, { 'cache-control': 'no-store' })
  } catch (error) {
    if (error instanceof ApiError) return c.json(error.body(), error.status as 400, { 'cache-control': 'no-store' })
    throw error
  }
}

activity.post('/activity/push', (c) =>
  jsonAct(c, async (who) => {
    if (!vapidKeyOf(c.env)) throw new ApiError(503, 'push_not_set_up', 'Notifications are not set up on this site yet.', 'Nothing to do here; the activity page still has everything.')
    const device = checkDevice(await readJson(c, SIZES.smallBody), c.env)
    if (!device) throw invalid('subscription', 'is not a push subscription this site can send to.', 'Turn notifications on again from this page, in a browser that supports them.')
    await addDevice(c.env.DB, who.id, device, labelFor(c.req.header('user-agent') ?? ''), c.get('deps').now())
    return { devices: (await devicesOf(c.env.DB, who.id)).length, max_devices: MAX_DEVICES }
  }),
)

activity.post('/activity/push/off', (c) =>
  jsonAct(c, async (who) => {
    const body = await readJson(c, SIZES.smallBody)
    if (typeof body.endpoint !== 'string' || body.endpoint.length > MAX_ENDPOINT) throw invalid('endpoint', 'must be the address of the subscription to remove.', 'Send the endpoint of this browser\'s subscription.')
    await removeEndpoint(c.env.DB, who.id, body.endpoint)
    return {}
  }),
)
