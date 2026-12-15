/**
 * Web push for activity: a person's devices (browsers and phones that turned notifications on), what they want pushed,
 * and the sending. The encryption and the signature are src/webpush.ts (RFC 8291 and RFC 8292 over WebCrypto, checked
 * against the RFC's own worked example); this file is what decides who is sent what, and when.
 *
 * Sent after the reply (`announce` in src/notify.ts), never on the request's clock. A burst does not become a burst of
 * pushes: for each person and kind at most one push goes out a minute, and it says how many things happened since the last
 * ("5 new likes"), counted from the notifications themselves. The in-app activity page always has everything.
 *
 * What a push says is built here from the kind of event, the actor's handle (a-z, 0-9, underscore) and the words of the
 * recipient's OWN post: never the text a stranger wrote (a reply's body, someone's display name), because a push lands on
 * a lock screen under this site's name and must not carry a stranger's message.
 *
 * Without `VAPID_PRIVATE_KEY` (or with one that is not a whole P-256 key) nothing is ever sent and the activity page does
 * not offer push; the in-app activity works regardless.
 */
import { noticePostAddress, type Visibility } from './address'
import { bytesOf } from './base64url'
import type { Db, Deps, Env } from './db'
import type { Made } from './notify'
import { labelOf, verb, type NoticeKind } from './words'
import { encryptPayload, parseVapidKey, vapidAuthorization, type VapidKey, type VapidTokens } from './webpush'

// ---- The key ----------------------------------------------------------------------------------------------------------

const keys = new Map<string, VapidKey | null>()
const tokens: VapidTokens = new Map()

/** The signing key from the secret, or null (unset, or not a whole P-256 JWK). Parsed once per distinct value. */
export function vapidKeyOf(env: Pick<Env, 'VAPID_PRIVATE_KEY'>): VapidKey | null {
  const raw = env.VAPID_PRIVATE_KEY
  if (!raw) return null
  if (!keys.has(raw)) keys.set(raw, parseVapidKey(raw))
  return keys.get(raw) ?? null
}

/** The contact the push services are given (RFC 8292 `sub`): a mailto: or https: address. */
export const vapidSubject = (env: Pick<Env, 'VAPID_SUBJECT'>) => env.VAPID_SUBJECT || 'mailto:hello@splown.com'

// ---- What may be sent to ----------------------------------------------------------------------------------------------

/** Push services that are one host, matched exactly. */
export const PUSH_SERVICE_HOSTS: readonly string[] = ['fcm.googleapis.com']
/** Push services that are a domain: any host under it (never the bare domain, never a longer name that merely ends the same way). */
export const PUSH_SERVICE_DOMAINS: readonly string[] = ['push.apple.com', 'push.services.mozilla.com', 'notify.windows.com']

const onLocalhost = (env: Pick<Env, 'APP_ORIGIN'>) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(env.APP_ORIGIN)

/**
 * Whether an address is one the Worker may send to. The address came in a request and the Worker later POSTs to it, so
 * only the known browsers' push services are accepted (https, the default port, no credentials): a person cannot point
 * this Worker at an address of their choosing. A run on localhost also takes a local address, so a push can be tried
 * end to end against a stand-in service on the same machine.
 */
export function isPushEndpoint(endpoint: string, env: Pick<Env, 'APP_ORIGIN'>): boolean {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return false
  }
  if (url.username !== '' || url.password !== '') return false
  if (onLocalhost(env) && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) return url.protocol === 'http:' || url.protocol === 'https:'
  const known = PUSH_SERVICE_HOSTS.includes(url.hostname) || PUSH_SERVICE_DOMAINS.some((d) => url.hostname.endsWith(`.${d}`))
  return url.protocol === 'https:' && known && url.port === ''
}

// ---- Devices ----------------------------------------------------------------------------------------------------------

export const MAX_DEVICES = 10
export const MAX_ENDPOINT = 1024

export type DeviceInput = { endpoint: string; p256dh: string; auth: string }

/** A subscription as `PushSubscription.toJSON()` gives it, checked; null when anything is wrong. */
export function checkDevice(body: unknown, env: Pick<Env, 'APP_ORIGIN'>): DeviceInput | null {
  if (body === null || typeof body !== 'object') return null
  const b = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }
  if (typeof b.endpoint !== 'string' || b.endpoint.length > MAX_ENDPOINT || !isPushEndpoint(b.endpoint, env)) return null
  const { p256dh, auth } = b.keys ?? {}
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null
  const pub = bytesOf(p256dh)
  const sec = bytesOf(auth)
  if (pub?.length !== 65 || pub[0] !== 4 || sec?.length !== 16) return null
  return { endpoint: b.endpoint, p256dh, auth }
}

/** A name for a device that a person will recognise in their list: "Chrome on Android". */
export function labelFor(userAgent: string): string {
  const os = /Android/.test(userAgent) ? 'Android' : /iPhone|iPad/.test(userAgent) ? 'iOS' : /Macintosh/.test(userAgent) ? 'a Mac' : /Windows/.test(userAgent) ? 'Windows' : /Linux/.test(userAgent) ? 'Linux' : 'a computer'
  const browser = /Edg\//.test(userAgent) ? 'Edge' : /Firefox\//.test(userAgent) ? 'Firefox' : /Chrome\//.test(userAgent) ? 'Chrome' : /Safari\//.test(userAgent) ? 'Safari' : 'a browser'
  return `${browser} on ${os}`
}

/** Add this browser to a person's devices, or move it to them if it was another person's. Keeps their ten newest. */
export async function addDevice(db: Db, personId: number, device: DeviceInput, label: string, now: number): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO push_subscriptions (account_id, endpoint, p256dh, auth, label, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (endpoint) DO UPDATE SET account_id = excluded.account_id, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, last_error = NULL`,
      )
      .bind(personId, device.endpoint, device.p256dh, device.auth, label, now),
    db
      .prepare(`DELETE FROM push_subscriptions WHERE account_id = ?1 AND id NOT IN (SELECT id FROM push_subscriptions WHERE account_id = ?1 ORDER BY id DESC LIMIT ${MAX_DEVICES})`)
      .bind(personId),
  ])
}

export async function removeEndpoint(db: Db, personId: number, endpoint: string): Promise<void> {
  await db.prepare(`DELETE FROM push_subscriptions WHERE account_id = ? AND endpoint = ?`).bind(personId, endpoint).run()
}

export async function removeDevice(db: Db, personId: number, id: number): Promise<boolean> {
  const [result] = await db.batch([db.prepare(`DELETE FROM push_subscriptions WHERE account_id = ? AND id = ?`).bind(personId, id)])
  return (result?.meta?.changes ?? 0) > 0
}

export type DeviceRow = { id: number; endpoint: string; p256dh: string; auth: string; label: string; created_at: number; last_ok_at: number | null; last_error: string | null }

export async function devicesOf(db: Db, personId: number): Promise<DeviceRow[]> {
  const { results } = await db
    .prepare(`SELECT id, endpoint, p256dh, auth, label, created_at, last_ok_at, last_error FROM push_subscriptions WHERE account_id = ? ORDER BY id`)
    .bind(personId)
    .all<DeviceRow>()
  return results
}

// ---- What a person wants pushed ---------------------------------------------------------------------------------------

export type Settings = { likes: boolean; replies: boolean; follows: boolean }
const COLUMN: Record<NoticeKind, keyof Settings> = { like: 'likes', reply: 'replies', follow: 'follows' }

export async function settingsOf(db: Db, personId: number): Promise<Settings> {
  const row = await db.prepare(`SELECT likes, replies, follows FROM push_settings WHERE account_id = ?`).bind(personId).first<{ likes: number; replies: number; follows: number }>()
  return row ? { likes: row.likes === 1, replies: row.replies === 1, follows: row.follows === 1 } : { likes: true, replies: true, follows: true }
}

export async function saveSettings(db: Db, personId: number, s: Settings): Promise<void> {
  await db
    .prepare(
      `INSERT INTO push_settings (account_id, likes, replies, follows) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (account_id) DO UPDATE SET likes = excluded.likes, replies = excluded.replies, follows = excluded.follows`,
    )
    .bind(personId, s.likes ? 1 : 0, s.replies ? 1 : 0, s.follows ? 1 : 0)
    .run()
}

// ---- Sending ----------------------------------------------------------------------------------------------------------

export interface PushPort {
  send(endpoint: string, init: { headers: Record<string, string>; body: Uint8Array }): Promise<{ status: number }>
}

export const PUSH_TIMEOUT_MS = 4000

/** The push service over `fetch`: one POST, and its status; a request past the timeout is no answer (it throws). */
export const pushOverFetch: PushPort = {
  async send(endpoint, init) {
    const res = await fetch(endpoint, { method: 'POST', headers: init.headers, body: init.body as BodyInit, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS) })
    await res.arrayBuffer().catch(() => undefined)
    return { status: res.status }
  },
}

export type Outcome = 'delivered' | 'gone' | 'refused' | 'failed'

/** What a push service's answer means: 2xx delivered; 404/410 the browser dropped this device; 400/401/403 refused (it was turned on under another key); else failed. */
export function outcomeOf(status: number | null): Outcome {
  if (status === null) return 'failed'
  if (status >= 200 && status < 300) return 'delivered'
  if (status === 404 || status === 410) return 'gone'
  if (status === 400 || status === 401 || status === 403) return 'refused'
  return 'failed'
}

export type Message = { title: string; body: string; tag: string; path: string }

/** One day: a device that is off for longer than that has missed it, and an old "5 likes" is not worth showing later. */
export const PUSH_TTL_S = 24 * 60 * 60

/** Send one message to each of these devices. Never throws: a failure is the device's recorded outcome. Returns how many were delivered. */
export async function sendToDevices(env: Env, deps: Deps, devices: DeviceRow[], message: Message): Promise<number> {
  const key = vapidKeyOf(env)
  if (!key || devices.length === 0) return 0
  const port = deps.push ?? pushOverFetch
  const plaintext = new TextEncoder().encode(JSON.stringify({ v: 1, ...message }))
  const results = await Promise.all(
    devices.map(async (d) => {
      let status: number | null = null
      try {
        if (!isPushEndpoint(d.endpoint, env)) throw new Error('not a push service address')
        const pub = bytesOf(d.p256dh)
        const sec = bytesOf(d.auth)
        if (!pub || !sec) throw new Error('bad device keys')
        const body = await encryptPayload({ plaintext, uaPublic: pub, authSecret: sec })
        const authorization = await vapidAuthorization(key, d.endpoint, deps.now(), vapidSubject(env), tokens)
        status = (
          await port.send(d.endpoint, {
            headers: {
              Authorization: authorization,
              'Content-Encoding': 'aes128gcm',
              'Content-Type': 'application/octet-stream',
              TTL: String(PUSH_TTL_S),
              Urgency: 'normal',
              Topic: message.tag.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'splown',
            },
            body,
          })
        ).status
      } catch {
        status = null
      }
      return { id: d.id, outcome: outcomeOf(status), status }
    }),
  )
  const now = deps.now()
  const writes = results.map((r) => {
    if (r.outcome === 'delivered') return env.DB.prepare(`UPDATE push_subscriptions SET last_ok_at = ?, last_error = NULL WHERE id = ?`).bind(now, r.id)
    if (r.outcome === 'gone') return env.DB.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).bind(r.id)
    const why = r.outcome === 'refused' ? `The push service refused the notification (${r.status}). Turn notifications off and on again on that device.` : r.status === null ? 'The push service did not answer.' : `The push service did not take the notification (${r.status}).`
    return env.DB.prepare(`UPDATE push_subscriptions SET last_error = ? WHERE id = ?`).bind(why, r.id)
  })
  await env.DB.batch(writes)
  // The device's id and the outcome, never what was said.
  for (const r of results) console.log(`[splown] push device ${r.id} ${r.outcome}`)
  return results.filter((r) => r.outcome === 'delivered').length
}

// ---- Deciding what to send --------------------------------------------------------------------------------------------

/** At most one push per person per kind in this long. */
export const PUSH_WINDOW_MS = 60_000

type Item = { id: number; handle: string; post_id: number | null; post_title: string | null; post_body: string | null; post_is_reply: number | null; post_visibility: Visibility | null; post_key: string | null }

const PLURAL: Record<NoticeKind, [string, string]> = { like: ['like', 'likes'], reply: ['reply', 'replies'], follow: ['follower', 'followers'] }

/** The words of a push for these notifications (newest first), all of one kind. */
export function compose(kind: NoticeKind, items: Item[]): Message {
  const first = items[0]!
  const tag = COLUMN[kind]
  if (items.length === 1) {
    const label = labelOf(first)
    const named = label ? `“${label}”` : ''
    const title = `@${first.handle} ${verb({ kind, post_is_reply: first.post_is_reply })}`
    if (kind === 'follow') return { title, body: 'See what they have made.', tag, path: `/@${first.handle}` }
    // The page's own address: an unlisted page is opened at its unlisted address, which its person already holds, never at its number.
    return { title, body: named, tag, path: `/p/${noticePostAddress({ post_id: first.post_id, post_visibility: first.post_visibility, post_key: first.post_key })}` }
  }
  const who = [...new Set(items.map((i) => `@${i.handle}`))]
  const others = who.length - 2
  const names = who.length <= 2 ? who.join(' and ') : `${who.slice(0, 2).join(', ')} and ${others} ${others === 1 ? 'other' : 'others'}`
  const act = kind === 'like' ? 'liked your posts' : kind === 'reply' ? 'replied to your posts' : 'followed you'
  return { title: `${items.length} new ${PLURAL[kind][1]}`, body: `${names} ${act}`, tag, path: '/activity' }
}

/**
 * After a notification was recorded: push it to the person's devices if they have any, want this kind, and have not
 * been pushed this kind in the last minute. The minute is claimed with a compare-and-swap on `push_sent`, so two
 * writes at once send one push. What was skipped inside the minute is counted into the next one.
 */
export async function announcePush(env: Env, deps: Deps, made: Made): Promise<void> {
  if (!vapidKeyOf(env)) return
  const db = env.DB
  const devices = await devicesOf(db, made.recipientId)
  if (devices.length === 0) return
  const settings = await settingsOf(db, made.recipientId)
  if (!settings[COLUMN[made.kind]]) return

  const now = deps.now()
  const sent = await db.prepare(`SELECT last_at, last_id FROM push_sent WHERE account_id = ? AND kind = ?`).bind(made.recipientId, made.kind).first<{ last_at: number; last_id: number }>()
  if (sent && now - sent.last_at < PUSH_WINDOW_MS) return
  const claim = sent
    ? db.prepare(`UPDATE push_sent SET last_at = ?, last_id = ? WHERE account_id = ? AND kind = ? AND last_at = ?`).bind(now, made.id, made.recipientId, made.kind, sent.last_at)
    : db.prepare(`INSERT OR IGNORE INTO push_sent (account_id, kind, last_at, last_id) VALUES (?, ?, ?, ?)`).bind(made.recipientId, made.kind, now, made.id)
  const [claimed] = await db.batch([claim])
  if ((claimed?.meta?.changes ?? 0) !== 1) return

  // Everything of this kind since the last push (or just this one, the first time), newest first.
  const since = sent ? sent.last_id : made.id - 1
  const { results } = await db
    .prepare(
      `SELECT n.id, a.handle, n.post_id, p.title AS post_title, p.body AS post_body, p.reply_to IS NOT NULL AS post_is_reply,
              p.visibility AS post_visibility, p.unlisted_key AS post_key
       FROM notifications n JOIN accounts a ON a.id = n.actor_id LEFT JOIN posts p ON p.id = n.post_id
       WHERE n.recipient_id = ? AND n.kind = ? AND n.id > ? ORDER BY n.id DESC LIMIT 100`,
    )
    .bind(made.recipientId, made.kind, since)
    .all<Item>()
  if (results.length === 0) return
  await db.prepare(`UPDATE push_sent SET last_id = ? WHERE account_id = ? AND kind = ? AND last_id < ?`).bind(results[0]!.id, made.recipientId, made.kind, results[0]!.id).run()
  await sendToDevices(env, deps, devices, compose(made.kind, results))
}

/** A message to every one of a person's devices at once, for the "send a test" button. Returns how many devices took it. */
export async function sendTest(env: Env, deps: Deps, personId: number): Promise<{ devices: number; delivered: number }> {
  const devices = await devicesOf(env.DB, personId)
  const delivered = await sendToDevices(env, deps, devices, { title: 'Notifications are on', body: 'This is a test from splown.', tag: 'test', path: '/activity' })
  return { devices: devices.length, delivered }
}
