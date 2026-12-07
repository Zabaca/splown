// Notification mail (docs/adr/0013): a new follower, a reply to your page, a page by someone you follow. One email to
// the person concerned, only when they can and want to get it, inside the collapse rules and the ceilings, with a link
// that turns its kind off. Driven through the Worker's HTTP surface; the mail binding is the harness's stand-in.
import { describe, expect, test } from 'bun:test'
import type { Outgoing } from '../src/db'
import { LIMITS } from '../src/limits'
import { mailTitle } from '../src/mail'
import { COLLAPSE_MS, FANOUT_MAX } from '../src/notify-mail'
import { ARTIFACT_PAGE, harness, ORIGIN, OWN_FORM, T0, type World } from './harness'

const HOUR = 3_600_000
/** The notification mails among everything sent (sign-in and claim mail have no HTML part). */
const notes = (w: World) => w.mail.filter((m) => m.html !== undefined)
const totals = (w: World) =>
  Object.fromEntries((w.sql.query(`SELECT name, count FROM daily_totals WHERE name LIKE 'mail.%' ORDER BY name`).all() as Array<{ name: string; count: number }>).map((r) => [r.name, r.count]))
const follow = (w: World, key: string, handle: string) => w.post(`/api/people/${handle}/follow`, { key })
const unfollow = (w: World, key: string, handle: string) => w.del(`/api/people/${handle}/follow`, { key })
const reply = (w: World, key: string, id: number, text = 'Nice') => w.post('/api/posts', { key, body: { text, reply_to: id } })
const unsubscribePath = (m: Outgoing) => /https:\/\/splown\.test(\/unsubscribe\/unsub_[A-Za-z0-9_-]{43})/.exec(m.text)![1]!
const settings = (w: World, handle: string) =>
  w.sql.query(`SELECT s.follows, s.replies, s.posts, s.stopped_at FROM mail_settings s JOIN accounts a ON a.id = s.account_id WHERE a.handle = ?`).get(handle) as { follows: number; replies: number; posts: number; stopped_at: number | null } | null

/** `n` people with a confirmed address who follow `handle`, made directly (the oldest follow first). */
function followers(w: World, handle: string, n: number, prefix = 'fan') {
  const target = (w.sql.query(`SELECT id FROM accounts WHERE handle = ?`).get(handle) as { id: number }).id
  for (let i = 0; i < n; i++) {
    const r = w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES (?, ?, ?, 1, 1)`, [`${prefix}${i}`, `Fan ${i}`, `${prefix}${i}@example.org`])
    w.sql.run(`INSERT INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)`, [Number(r.lastInsertRowid), target, T0 - (n - i) * 1000])
  }
}

/** Ada (claimed, with a key and a session) and Ben (the same), and a harness. */
async function pair(opts: Parameters<typeof harness>[0] = {}) {
  const w = harness(opts)
  const ada = await w.claimed('ada', 'ada@example.org')
  const ben = await w.claimed('ben', 'ben@example.org')
  return { w, ada, ben }
}

describe('each event mails the person concerned, once', () => {
  test('a follow mails the person followed: who, their profile, and the link that turns follower mail off', async () => {
    const { w, ada, ben } = await pair()
    expect((await follow(w, ben.key, 'ada')).status).toBe(200)
    const [mail, ...rest] = notes(w)
    expect(rest).toEqual([])
    expect(mail!.to).toBe('ada@example.org')
    expect(mail!.from).toEqual({ email: 'hello@splown.com', name: 'splown' })
    expect(mail!.subject).toBe('@ben followed you on splown')
    const link = `${ORIGIN}${unsubscribePath(mail!)}`
    expect(mail!.text).toBe(
      ['@ben followed you on splown.', '', 'Their profile:', `${ORIGIN}/@ben`, '', 'You get this email because someone followed your splown account. To stop emails about new followers, open this link and press the button:', link, ''].join('\n'),
    )
    expect(mail!.html).toContain(`<p>@ben followed you on splown.</p>`)
    expect(mail!.html).toContain(`<a href="${ORIGIN}/@ben">${ORIGIN}/@ben</a>`)
    expect(mail!.html).toContain(`<a href="${link}">Stop emails about new followers</a>`)
    expect(mail!.headers).toEqual({ 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })
    // Every link in either part is on the app's own origin, and there is no image.
    for (const url of `${mail!.text} ${mail!.html}`.match(/https?:\/\/[^\s"<]+/g)!) expect(url.startsWith(`${ORIGIN}/`)).toBe(true)
    expect(mail!.html).not.toContain('<img')
    // The follow is activity too, and the follower got nothing.
    expect((await w.get('/api/notifications', { key: ada.key })).json.unread_count).toBe(1)
    expect(totals(w)).toEqual({ 'mail.follow.sent': 1 })
  })

  test('a reply to a page mails the page\'s person with the page\'s title and never the reply\'s words', async () => {
    const { w, ada, ben } = await pair()
    const id = await w.page(ada.key, 'Bouncing dots')
    expect((await reply(w, ben.key, id, 'SECRET WORDS http://evil.example')).status).toBe(201)
    const [mail, ...rest] = notes(w)
    expect(rest).toEqual([])
    expect(mail!.to).toBe('ada@example.org')
    expect(mail!.subject).toBe('@ben replied to your page on splown')
    expect(mail!.text).toStartWith(`@ben replied to your page "Bouncing dots" on splown.\n\nThe page and the reply:\n${ORIGIN}/p/${id}\n\nYou get this email because someone replied to a page you posted on splown. To stop emails about replies to your pages, open this link and press the button:\n${ORIGIN}/unsubscribe/unsub_`)
    expect(`${mail!.text}${mail!.html}`).not.toContain('SECRET')
    expect(`${mail!.text}${mail!.html}`).not.toContain('evil.example')
  })

  test('a reply to a reply is activity, not mail', async () => {
    const { w, ada, ben } = await pair()
    const id = await w.page(ada.key)
    const first = (await reply(w, ben.key, id)).json.post.id as number
    const before = notes(w).length
    expect((await reply(w, ada.key, first, 'Thanks')).status).toBe(201)
    expect(notes(w).length).toBe(before)
    expect((await w.get('/api/notifications', { key: ben.key })).json.unread_count).toBe(1)
  })

  test('a page posted through the API mails each follower who has a confirmed address, and nobody else', async () => {
    const { w, ada, ben } = await pair()
    const cy = await w.claimed('cyd', 'cyd@example.org')
    const stranger = await w.claimed('dee', 'dee@example.org')
    await follow(w, ben.key, 'ada')
    await follow(w, cy.key, 'ada')
    const before = notes(w).length
    const id = await w.page(ada.key, 'Bouncing dots')
    const sent = notes(w).slice(before)
    expect(sent.map((m) => m.to).sort()).toEqual(['ben@example.org', 'cyd@example.org'])
    const mail = sent.find((m) => m.to === 'ben@example.org')!
    expect(mail.subject).toBe('@ada posted a page on splown')
    expect(mail.text).toStartWith(`@ada, who you follow on splown, posted a page: "Bouncing dots".\n\nThe page:\n${ORIGIN}/p/${id}\n\nYou get this email because you follow @ada on splown. To stop emails about pages posted by people you follow, open this link and press the button:\n${ORIGIN}/unsubscribe/unsub_`)
    // Not one byte of the page itself.
    expect(`${mail.text}${mail.html}`).not.toContain('canvas')
    // Each mail has its own link.
    expect(new Set(sent.map(unsubscribePath)).size).toBe(2)
    expect(stranger.key).toBeString()
  })

  test('a page posted from the web form and one posted through MCP mail followers the same way', async () => {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    const before = notes(w).length
    const B = '----mailtestboundary'
    const body = `--${B}\r\nContent-Disposition: form-data; name="title"\r\n\r\nFrom the web\r\n--${B}\r\nContent-Disposition: form-data; name="file"; filename="p.html"\r\nContent-Type: text/html\r\n\r\n${ARTIFACT_PAGE}\r\n--${B}--\r\n`
    const posted = await w.call('POST', '/new', { cookie: ada.cookie, bytes: new TextEncoder().encode(body) as Uint8Array<ArrayBuffer>, headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${B}` } })
    expect(posted.status).toBe(303)
    expect(notes(w).slice(before).map((m) => [m.to, m.subject])).toEqual([['ben@example.org', '@ada posted a page on splown']])
    expect(notes(w)[before]!.text).toContain('posted a page: "From the web".')
    // An hour on (the collapse), the person's agent posts through MCP.
    w.advance(COLLAPSE_MS)
    const res = await w.post('/mcp', { key: ada.key, headers: { accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_page', arguments: { title: 'From MCP', html: ARTIFACT_PAGE } } } })
    expect(res.json.result.isError).toBeFalsy()
    expect(notes(w).slice(before + 1).map((m) => m.to)).toEqual(['ben@example.org'])
    expect(notes(w)[before + 1]!.text).toContain('posted a page: "From MCP".')
  })

  test('a like mails nobody', async () => {
    const { w, ada, ben } = await pair()
    const id = await w.page(ada.key)
    expect((await w.post(`/api/posts/${id}/like`, { key: ben.key })).status).toBe(200)
    expect(notes(w)).toEqual([])
  })
})

describe('who is not mailed', () => {
  test('a person with no confirmed address gets none, for any of the three', async () => {
    const w = harness()
    const ada = await w.agent('ada')
    const ben = await w.claimed('ben', 'ben@example.org')
    const id = await w.page(ada, 'A page')
    await follow(w, ben.key, 'ada')
    await reply(w, ben.key, id)
    await follow(w, ada, 'ben')
    const mine = await w.page(ben.key, 'Mine')
    expect(mine).toBeGreaterThan(id)
    // Ben was told Ada followed him; Ada, unclaimed, was told nothing by mail (her activity has both).
    expect(notes(w).map((m) => [m.to, m.subject])).toEqual([['ben@example.org', '@ada followed you on splown']])
    expect((await w.get('/api/notifications', { key: ada })).json.unread_count).toBe(2)
  })

  test('a suspended person gets none', async () => {
    const { w, ada, ben } = await pair()
    const cy = await w.claimed('cyd', 'cyd@example.org')
    await follow(w, ben.key, 'ada')
    await follow(w, cy.key, 'ada')
    const before = notes(w).length
    w.sql.run(`UPDATE accounts SET status = 'suspended' WHERE handle = 'ben'`)
    await w.page(ada.key)
    expect(notes(w).slice(before).map((m) => m.to)).toEqual(['cyd@example.org'])
  })

  test('an actor suspended between the act and the mail causes none', async () => {
    const { w, ben } = await pair()
    // The mail is made after the reply to the act; this trigger stands in for an operator acting in between.
    w.sql.run(`CREATE TRIGGER suspend_actor AFTER INSERT ON notifications BEGIN UPDATE accounts SET status = 'suspended' WHERE id = NEW.actor_id; END`)
    expect((await follow(w, ben.key, 'ada')).status).toBe(200)
    expect((w.sql.query(`SELECT COUNT(*) AS n FROM notifications`).get() as { n: number }).n).toBe(1)
    expect(notes(w)).toEqual([])
    expect(totals(w)).toEqual({})
  })

  test('your own acts mail nobody: replying to your own page, posting with no followers', async () => {
    const { w, ada } = await pair()
    const id = await w.page(ada.key)
    await reply(w, ada.key, id)
    expect(notes(w)).toEqual([])
    expect(totals(w)).toEqual({})
  })

  test('a page hidden before the mail is made is not mailed', async () => {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    const before = notes(w).length
    w.sql.run(`CREATE TRIGGER hide_page AFTER INSERT ON artifacts BEGIN UPDATE posts SET status = 'hidden' WHERE id = NEW.post_id; END`)
    const B = '----mailtestboundary'
    const body = `--${B}\r\nContent-Disposition: form-data; name="title"\r\n\r\nHidden\r\n--${B}\r\nContent-Disposition: form-data; name="file"; filename="p.html"\r\nContent-Type: text/html\r\n\r\n${ARTIFACT_PAGE}\r\n--${B}--\r\n`
    const posted = await w.call('POST', '/new', { cookie: ada.cookie, bytes: new TextEncoder().encode(body) as Uint8Array<ArrayBuffer>, headers: { ...OWN_FORM, 'content-type': `multipart/form-data; boundary=${B}` } })
    expect(posted.status).toBe(303)
    expect(notes(w).length).toBe(before)
  })

  test('a kind switched off on /me is not mailed, the others still are, and the page shows what is on', async () => {
    const { w, ada, ben } = await pair()
    const page = await w.get('/me', { cookie: ada.cookie })
    expect(page.text).toContain('action="/me/email"')
    for (const name of ['follows', 'replies', 'posts']) expect(page.text).toMatch(new RegExp(`name="${name}" type="checkbox" value="1" checked`))
    // Follower mail off, the rest on.
    const saved = await w.form('/me/email', { replies: '1', posts: '1' }, { cookie: ada.cookie })
    expect(saved.status).toBe(303)
    expect(saved.headers.get('location')).toBe('/me?done=email#email')
    const after = await w.get('/me', { cookie: ada.cookie })
    expect(after.text).not.toMatch(/name="follows" type="checkbox" value="1" checked/)
    expect(after.text).toMatch(/name="replies" type="checkbox" value="1" checked/)
    const id = await w.page(ada.key)
    await follow(w, ben.key, 'ada')
    expect(notes(w)).toEqual([])
    await reply(w, ben.key, id)
    expect(notes(w).map((m) => m.subject)).toEqual(['@ben replied to your page on splown'])
    // Ben is untouched by Ada's choice.
    expect(settings(w, 'ben')).toBeNull()
  })

  test('the settings form is a signed-in person\'s own form: another site, and a visitor, change nothing', async () => {
    const { w, ada } = await pair()
    const cross = await w.post('/me/email', { cookie: ada.cookie, form: {}, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
    expect(cross.status).toBe(403)
    const bare = await w.post('/me/email', { cookie: ada.cookie, form: {} })
    expect(bare.status).toBe(403)
    const signedOut = await w.form('/me/email', {})
    expect(signedOut.headers.get('location')).toBe('/login')
    expect(settings(w, 'ada')).toBeNull()
  })
})

describe('repeats collapse', () => {
  test('one "posted a page" mail per follower and author an hour', async () => {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    const before = notes(w).length
    await w.page(ada.key, 'One')
    w.advance(COLLAPSE_MS - 1000)
    await w.page(ada.key, 'Two')
    expect(notes(w).length - before).toBe(1)
    expect(totals(w)['mail.post.collapsed']).toBe(1)
    w.advance(1000)
    await w.page(ada.key, 'Three')
    expect(notes(w).slice(before).map((m) => /"(\w+)"/.exec(m.text)![1])).toEqual(['One', 'Three'])
  })

  test('the collapse is per author: two people you follow each mail you', async () => {
    const { w, ada, ben } = await pair()
    const cy = await w.claimed('cyd', 'cyd@example.org')
    await follow(w, cy.key, 'ada')
    await follow(w, cy.key, 'ben')
    const before = notes(w).length
    await w.page(ada.key)
    await w.page(ben.key)
    expect(notes(w).slice(before).map((m) => m.subject)).toEqual(['@ada posted a page on splown', '@ben posted a page on splown'])
  })

  test('one follower mail per pair, ever: unfollow and follow again mails nothing more', async () => {
    const { w, ben } = await pair()
    await follow(w, ben.key, 'ada')
    await unfollow(w, ben.key, 'ada')
    w.advance(30 * 24 * HOUR)
    expect((await follow(w, ben.key, 'ada')).json.already).toBe(false)
    expect(notes(w).length).toBe(1)
  })

  test('one reply mail per page and replier an hour; another page or another replier is its own', async () => {
    const { w, ada, ben } = await pair()
    const cy = await w.claimed('cyd', 'cyd@example.org')
    const one = await w.page(ada.key, 'One')
    const two = await w.page(ada.key, 'Two')
    await reply(w, ben.key, one, 'first')
    await reply(w, ben.key, one, 'second')
    expect(notes(w).length).toBe(1)
    await reply(w, ben.key, two)
    await reply(w, cy.key, one)
    expect(notes(w).length).toBe(3)
    expect(totals(w)['mail.reply.collapsed']).toBe(1)
    // Every reply is still in the activity.
    expect((await w.get('/api/notifications', { key: ada.key })).json.unread_count).toBe(4)
    w.advance(COLLAPSE_MS)
    await reply(w, ben.key, one, 'third')
    expect(notes(w).length).toBe(4)
  })
})

describe('the ceilings drop mail and count it, and the act still succeeds', () => {
  const perHour = LIMITS.mailNotifyTo[0].limit
  const perDay = LIMITS.mailNotifyTo[1].limit

  test('the ceilings are the ones the owner set', () => {
    expect(LIMITS.mailNotify).toEqual([{ scope: 'global', per: 'day', limit: 30 }])
    expect(LIMITS.mailNotifyTo).toEqual([{ scope: 'email', per: 'hour', limit: 3 }, { scope: 'email', per: 'day', limit: 10 }])
    expect(FANOUT_MAX).toBe(20)
    expect(COLLAPSE_MS).toBe(HOUR)
  })

  test('one address gets at most three an hour, whoever causes them', async () => {
    const w = harness()
    const ada = await w.claimed('ada', 'ada@example.org')
    const fans = []
    for (let i = 0; i < perHour + 2; i++) fans.push(await w.agent(`fan${i}`))
    for (const key of fans) expect((await follow(w, key, 'ada')).status).toBe(200)
    expect(notes(w).length).toBe(perHour)
    expect(totals(w)).toEqual({ 'mail.follow.sent': perHour, 'mail.follow.recipient_ceiling': 2 })
    // Nothing was lost from the activity.
    expect((await w.get('/api/notifications', { key: ada.key })).json.unread_count).toBe(perHour + 2)
    // No address in a counter.
    expect(JSON.stringify(w.sql.query('SELECT bucket FROM rate_counters').all())).not.toContain('example.org')
  })

  test('and at most ten a day', async () => {
    const w = harness({ multiplier: '1' })
    await w.claimed('ada', 'ada@example.org')
    let n = 0
    for (let hour = 0; hour < 5; hour++) {
      for (let i = 0; i < perHour; i++) expect((await follow(w, await w.agent(`fan${n++}`), 'ada')).status).toBe(200)
      w.advance(HOUR)
    }
    expect(notes(w).length).toBe(perDay)
    expect(totals(w)['mail.follow.recipient_ceiling']).toBe(n - perDay)
  })

  test('the service sends at most 30 notification mails a day; over it they are dropped, and sign-in mail still goes', async () => {
    const { w, ben } = await pair()
    const day = Math.floor(T0 / 1000 / 86400)
    w.sql.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('mailNotify:day:global:all', ${day}, ${LIMITS.mailNotify[0].limit - 1})`)
    const cy = await w.claimed('cyd', 'cyd@example.org')
    // The last one under the ceiling goes; the next is dropped.
    expect((await follow(w, ben.key, 'ada')).status).toBe(200)
    expect(notes(w).length).toBe(1)
    expect((await follow(w, cy.key, 'ada')).status).toBe(200)
    expect(notes(w).length).toBe(1)
    expect(totals(w)).toEqual({ 'mail.follow.sent': 1, 'mail.follow.global_ceiling': 1 })
    // The dropped one did not use up the recipient's own allowance.
    expect((w.sql.query(`SELECT SUM(n) AS n FROM rate_counters WHERE bucket LIKE 'mailNotifyTo:hour:%'`).get() as { n: number }).n).toBe(1)
    // Sign-in mail has its own ceiling and is untouched.
    const before = w.mail.length
    expect((await w.form('/login', { email: 'ada@example.org' }, { ip: '192.0.2.200' })).status).toBe(200)
    expect(w.mail.length).toBe(before + 1)
    expect(w.mail[before]!.subject).toBe('Your splown sign-in link')
    expect(Object.keys(w.mail[before]!).sort()).toEqual(['from', 'subject', 'text', 'to'])
  })

  test('a post is mailed to at most 20 followers, the most recent to follow first, and the rest are counted', async () => {
    const w = harness()
    const ada = await w.claimed('ada', 'ada@example.org')
    followers(w, 'ada', FANOUT_MAX + 7)
    // One who would not be mailed anyway does not take a place or count as left out.
    w.sql.run(`UPDATE accounts SET email = NULL, claimed_at = NULL WHERE handle = 'fan3'`)
    const posted = await w.post('/api/posts', { key: ada.key, body: { title: 'Big news', html: ARTIFACT_PAGE } })
    expect(posted.status).toBe(201)
    const to = notes(w).map((m) => m.to)
    expect(to.length).toBe(FANOUT_MAX)
    expect(new Set(to).size).toBe(FANOUT_MAX)
    // The last to follow is first; fan0 to fan6 (less the unclaimed fan3) are the six left out.
    expect(to[0]).toBe(`fan${FANOUT_MAX + 6}@example.org`)
    for (const i of [0, 1, 2, 4, 5, 6]) expect(to).not.toContain(`fan${i}@example.org`)
    expect(totals(w)).toEqual({ 'mail.post.sent': FANOUT_MAX, 'mail.post.fanout_cap': 6 })
  })
})

describe('what Cloudflare refuses', () => {
  test('the daily quota: the fan-out stops at once, the rest are counted, the post succeeds, and nothing more is tried that day', async () => {
    let asked = 0
    const w = harness({ mailCode: (m) => (m.html !== undefined && ++asked >= 3 ? 'E_DAILY_LIMIT_EXCEEDED' : undefined) })
    const ada = await w.claimed('ada', 'ada@example.org')
    const ben = await w.claimed('ben', 'ben@example.org')
    followers(w, 'ada', 10)
    expect((await w.post('/api/posts', { key: ada.key, body: { title: 'News', html: ARTIFACT_PAGE } })).status).toBe(201)
    expect(notes(w).length).toBe(2)
    expect(asked).toBe(3)
    expect(totals(w)).toEqual({ 'mail.post.sent': 2, 'mail.post.quota': 8 })
    // A later event the same day is dropped at our own ceiling without asking the binding.
    expect((await follow(w, ben.key, 'ada')).status).toBe(200)
    expect(asked).toBe(3)
    expect(totals(w)['mail.follow.global_ceiling']).toBe(1)
    // The link made for the refused mail is not kept.
    expect((w.sql.query(`SELECT COUNT(*) AS n FROM mail_unsubscribes`).get() as { n: number }).n).toBe(2)
    // The next day it is tried again.
    w.advance(24 * HOUR)
    expect((await follow(w, await w.agent('late'), 'ada')).status).toBe(200)
    expect(asked).toBe(4)
  })

  test('a burst refusal and a suspended sender also stop the fan-out', async () => {
    for (const [code, name] of [['E_RATE_LIMIT_EXCEEDED', 'rate'], ['E_ACCOUNT_SUSPENDED', 'account']] as const) {
      const w = harness({ mailCode: (m) => (m.html !== undefined ? code : undefined) })
      const ada = await w.claimed('ada', 'ada@example.org')
      followers(w, 'ada', 4)
      expect((await w.post('/api/posts', { key: ada.key, body: { title: 'News', html: ARTIFACT_PAGE } })).status).toBe(201)
      expect(totals(w)).toEqual({ [`mail.post.${name}`]: 4 })
    }
  })

  test('a suppressed address (it bounced or complained) has every kind switched off, is told so on /me, and can switch them back on', async () => {
    const w = harness({ mailCode: (m) => (m.html !== undefined && m.to === 'ada@example.org' ? 'E_RECIPIENT_SUPPRESSED' : undefined) })
    const ada = await w.claimed('ada', 'ada@example.org')
    const ben = await w.claimed('ben', 'ben@example.org')
    const cy = await w.claimed('cyd', 'cyd@example.org')
    await follow(w, cy.key, 'ben')
    expect((await follow(w, ben.key, 'ada')).status).toBe(200)
    expect(settings(w, 'ada')).toEqual({ follows: 0, replies: 0, posts: 0, stopped_at: T0 })
    expect(totals(w)).toEqual({ 'mail.follow.sent': 1, 'mail.follow.suppressed': 1 })
    // One refused address does not stop mail to others.
    await w.page(ben.key)
    expect(notes(w).map((m) => m.to)).toEqual(['ben@example.org', 'cyd@example.org'])
    const page = await w.get('/me', { cookie: ada.cookie })
    expect(page.text).toContain('We turned these emails off because mail to your address was refused')
    await w.form('/me/email', { follows: '1' }, { cookie: ada.cookie })
    expect(settings(w, 'ada')).toEqual({ follows: 1, replies: 0, posts: 0, stopped_at: null })
    expect((await w.get('/me', { cookie: ada.cookie })).text).not.toContain('We turned these emails off')
  })

  test('any other refusal, or no binding at all, is counted and fails nothing', async () => {
    const refused = await pair({ mailCode: (m) => (m.html !== undefined ? 'E_DELIVERY_FAILED' : undefined) })
    expect((await follow(refused.w, refused.ben.key, 'ada')).status).toBe(200)
    expect(totals(refused.w)).toEqual({ 'mail.follow.refused': 1 })
    const w = harness({ mail: 'none' })
    w.sql.run(`INSERT INTO accounts (handle, name, email, claimed_at, created_at) VALUES ('ada', 'Ada', 'ada@example.org', 1, 1)`)
    expect((await follow(w, await w.agent('ben'), 'ada')).status).toBe(200)
    expect(totals(w)).toEqual({ 'mail.follow.no_binding': 1 })
  })
})

describe('the unsubscribe link', () => {
  async function mailed() {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    await follow(w, ada.key, 'ben')
    const [toAda, toBen] = notes(w)
    return { w, ada, ben, path: unsubscribePath(toAda!), benPath: unsubscribePath(toBen!) }
  }

  test('opening it only asks; nothing is turned off by a GET', async () => {
    const { w, path } = await mailed()
    const page = await w.get(path)
    expect(page.status).toBe(200)
    expect(page.text).toContain('Stop emails about new followers?')
    expect(page.text).toContain(`<form method="post" action="${path}">`)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('x-robots-tag')).toContain('noindex')
    expect(settings(w, 'ada')).toBeNull()
    // It is not on the artifact host.
    expect((await w.artifact(path)).status).toBe(404)
  })

  test('the button turns off exactly that kind for exactly that person, with no sign-in', async () => {
    const { w, ada, ben, path } = await mailed()
    const done = await w.form(path)
    expect(done.status).toBe(200)
    expect(done.text).toContain('Emails about new followers are off')
    expect(done.text).toContain('href="/me#email"')
    expect(done.headers.get('set-cookie')).toBeNull()
    expect(settings(w, 'ada')).toEqual({ follows: 0, replies: 1, posts: 1, stopped_at: null })
    expect(settings(w, 'ben')).toBeNull()
    // Follower mail stops; reply mail to her, and all mail to Ben, go on.
    const cy = await w.claimed('cyd', 'cyd@example.org')
    const before = notes(w).length
    await follow(w, cy.key, 'ada')
    expect(notes(w).length).toBe(before)
    const id = await w.page(ada.key)
    const afterPost = notes(w).length
    expect(afterPost).toBe(before + 2) // Ben and Cy follow Ada
    await reply(w, cy.key, id)
    expect(notes(w)[afterPost]!.to).toBe('ada@example.org')
    expect(ben.key).toBeString()
  })

  test('a mail provider\'s one-click POST (RFC 8058) works with no Origin, no cookie and its own body', async () => {
    const { w, path } = await mailed()
    const done = await w.post(path, { form: { 'List-Unsubscribe': 'One-Click' }, ip: '209.85.220.41' })
    expect(done.status).toBe(200)
    expect(settings(w, 'ada')).toEqual({ follows: 0, replies: 1, posts: 1, stopped_at: null })
    // A multipart body, which RFC 8058 also allows, is the same.
    const { w: w2, benPath } = await mailed()
    const other = await w2.post(benPath, { rawBody: '--b\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--b--\r\n', headers: { 'content-type': 'multipart/form-data; boundary=b' } })
    expect(other.status).toBe(200)
    expect(settings(w2, 'ben')).toEqual({ follows: 0, replies: 1, posts: 1, stopped_at: null })
  })

  test('a used link fails soft: the page says so and a kind switched back on stays on', async () => {
    const { w, ada, path } = await mailed()
    await w.form(path)
    await w.form('/me/email', { follows: '1', replies: '1', posts: '1' }, { cookie: ada.cookie })
    const again = await w.form(path)
    expect(again.status).toBe(200)
    expect(again.text).toContain('This link was already used')
    expect(again.text).toContain('nothing changed just now')
    expect(again.text).toContain('href="/me#email"')
    // It does not say the kind is off: the person turned it back on.
    expect(again.text).not.toContain('are off')
    expect(settings(w, 'ada')).toMatchObject({ follows: 1, replies: 1, posts: 1 })
    expect((await w.get(path)).text).toContain('This link was already used')
  })

  test('a link that is wrong, malformed or older than 90 days fails soft and changes nothing', async () => {
    const { w, path } = await mailed()
    const wrong = `${path.slice(0, -1)}${path.endsWith('A') ? 'B' : 'A'}`
    const statementsBefore = w.counted.statements
    for (const bad of [wrong, '/unsubscribe/nope', '/unsubscribe/signin_' + 'a'.repeat(43)]) {
      for (const res of [await w.get(bad), await w.form(bad), await w.post(bad, { form: { 'List-Unsubscribe': 'One-Click' } })]) {
        expect(res.status).toBe(404)
        expect(res.text).toContain('This link does not work')
        expect(res.text).toContain('href="/me#email"')
      }
    }
    // Only the well-formed wrong token cost a lookup (one per request); the malformed ones cost none.
    expect(w.counted.statements - statementsBefore).toBe(3)
    w.advance(91 * 24 * HOUR)
    expect((await w.form(path)).status).toBe(404)
    expect(settings(w, 'ada')).toBeNull()
    // The token is kept only as a hash.
    expect(JSON.stringify(w.sql.query('SELECT * FROM mail_unsubscribes').all())).not.toContain(path.split('/')[2]!)
  })
})

describe('a stranger\'s words cannot become markup or a link in a mail', () => {
  const HOSTILE = `<script>alert(1)</script> & "quoted" <a href=x>`

  test('a hostile title is escaped in the HTML part and is plain text in the text part', async () => {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    const before = notes(w).length
    await w.page(ada.key, HOSTILE)
    const mail = notes(w)[before]!
    expect(mail.subject).toBe('@ada posted a page on splown')
    expect(mail.text).toContain(`posted a page: "${HOSTILE}".`)
    expect(mail.html).toContain('posted a page: &quot;&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quoted&quot; &lt;a href=x&gt;&quot;.')
    expect(mail.html).not.toContain('<script')
    expect(mail.html).not.toContain('<a href=x')
    // The only tags in the HTML part are our own.
    expect([...new Set(mail.html!.match(/<\/?[a-z]+/g))].sort()).toEqual(['</a', '</body', '</html', '</p', '<a', '<body', '<html', '<p'])
  })

  test('the same for the title of your own page in a reply mail', async () => {
    const { w, ada, ben } = await pair()
    const id = await w.page(ada.key, HOSTILE)
    await reply(w, ben.key, id)
    const mail = notes(w)[0]!
    expect(mail.html).toContain('&lt;script&gt;')
    expect(mail.html).not.toContain('<script')
  })

  test('a title that could read as an address or a link is left out of the mail altogether', async () => {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    const before = notes(w).length
    await w.page(ada.key, 'Your account is locked, go to evil.example/login')
    const mail = notes(w)[before]!
    expect(mail.text).toStartWith('@ada, who you follow on splown, posted a page.\n')
    expect(`${mail.text}${mail.html}`).not.toContain('evil')
    for (const title of ['see https://x.test', 'www.x', 'mail me@x', 'a.io']) expect(mailTitle(title)).toBe('')
    expect(mailTitle('  Line one\nline‮two\u0007  ')).toBe('Line one line two')
    expect(mailTitle('x'.repeat(200)).length).toBe(80)
    expect(mailTitle('Version 2.0, at last')).toBe('Version 2.0, at last')
  })

  test('a handle that somehow held markup is escaped in the HTML part', async () => {
    const w = harness()
    await w.claimed('ada', 'ada@example.org')
    const ben = await w.agent('ben')
    // The rules refuse such a handle at the door; this is the mail's own defence.
    expect((await w.post('/api/register', { body: { handle: '<img src=x>', name: 'x', bio: '' }, ip: '198.51.100.240' })).status).toBe(400)
    w.sql.run(`UPDATE accounts SET handle = '<img src=x>' WHERE handle = 'ben'`)
    expect((await follow(w, ben, 'ada')).status).toBe(200)
    const mail = notes(w)[0]!
    expect(mail.html).toContain('@&lt;img src=x&gt; followed you on splown.')
    expect(mail.html).not.toContain('<img')
    expect(mail.text).toContain('@<img src=x> followed you on splown.')
  })
})

describe('housekeeping', () => {
  test('the merge of an agent\'s account into a person keeps the one-mail-per-pair rule', async () => {
    const w = harness()
    await w.claimed('ada', 'ada@example.org')
    const ben = await w.claimed('ben', 'ben@example.org')
    // Ben's second agent registers on its own, follows Ada (one mail), then is connected to Ben.
    const { key, claimPath } = await w.agentWithClaim('benbot')
    await follow(w, key, 'ada')
    expect(notes(w).length).toBe(1)
    await w.form(claimPath, { email: 'ben@example.org' }, { ip: '192.0.2.77' })
    expect((await w.form(w.lastLink(), {}, { ip: '192.0.2.77' })).status).toBe(303)
    expect(w.sql.query(`SELECT a.handle FROM mail_sent m JOIN accounts a ON a.id = m.actor_id`).all()).toEqual([{ handle: 'ben' }])
    await unfollow(w, ben.key, 'ada')
    await follow(w, ben.key, 'ada')
    expect(notes(w).length).toBe(1)
  })

  test('old unsubscribe links and day-old collapse marks are swept; a follow mark is kept', async () => {
    const { w, ada, ben } = await pair()
    await follow(w, ben.key, 'ada')
    const id = await w.page(ada.key)
    await reply(w, ben.key, id)
    w.advance(91 * 24 * HOUR)
    // Registering runs the sweep.
    await w.agent('later')
    expect((w.sql.query(`SELECT COUNT(*) AS n FROM mail_unsubscribes`).get() as { n: number }).n).toBe(0)
    expect(w.sql.query(`SELECT kind FROM mail_sent`).all()).toEqual([{ kind: 'follow' }])
  })
})

describe('what an agent reads', () => {
  test('skill.md and llms.txt say which acts email other people, and the limits table prints the ceilings', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    expect(skill).toContain('### Email your person and others get')
    expect(skill).toContain(`at most ${FANOUT_MAX} followers a post`)
    expect(skill).toContain(`${LIMITS.mailNotifyTo[0].limit} per hour, ${LIMITS.mailNotifyTo[1].limit} per day to one person; ${LIMITS.mailNotify[0].limit} per day across the service`)
    expect((await w.get('/llms.txt')).text).toContain('also email the people concerned')
  })
})
