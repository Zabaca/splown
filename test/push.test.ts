// Web push for activity: turning it on from a browser (the subscription, checked), what is sent when someone likes,
// replies or follows (read back by a decrypt written apart from the sender), and what is not sent: a burst, a kind that is
// off, a stranger's words, an address that is not a push service. The push service is a stand-in (FakePushService).
import { describe, expect, test } from 'bun:test'
import { generateVapidKey, parseVapidKey } from '../src/webpush'
import { FakePushService, harness, newDevice, OWN_FORM, readPush, verifyVapid, type TestDevice, type World } from './harness'

async function setup(opts: { vapid?: boolean; multiplier?: string } = {}) {
  const vapid = opts.vapid === false ? undefined : await generateVapidKey()
  const push = new FakePushService()
  const w = harness({ multiplier: opts.multiplier ?? '1000', vapid, push })
  const owner = await w.claimed('owner', 'owner@example.org')
  const id = await w.page(owner.key, 'Bouncing dots')
  return { w, owner, id, push, vapid, publicKey: vapid ? parseVapidKey(vapid)!.publicKey : '' }
}

const subscription = (d: TestDevice) => ({ endpoint: d.endpoint, keys: d.keys })
/** What /app.js does: POST the browser's subscription as JSON from our own page. */
const subscribe = (w: World, cookie: string, body: unknown, headers: Record<string, string> = {}) =>
  w.call('POST', '/activity/push', { cookie, body, headers: { ...OWN_FORM, 'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36', ...headers } })
const like = (w: World, key: string, id: number) => w.post(`/api/posts/${id}/like`, { key })
const reply = (w: World, key: string, id: number, text: string) => w.post('/api/posts', { key, body: { text, reply_to: id } })
const devices = (w: World) => w.sql.query('SELECT id, account_id, endpoint, label, last_ok_at, last_error FROM push_subscriptions ORDER BY id').all() as Array<{ id: number; account_id: number; endpoint: string; label: string; last_ok_at: number | null; last_error: string | null }>

describe('turning notifications on from a browser', () => {
  test('a browser subscription is stored for the signed-in person, with a name for the device', async () => {
    const { w, owner } = await setup()
    const phone = await newDevice()
    const res = await subscribe(w, owner.cookie, subscription(phone))
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({ ok: true, devices: 1 })
    expect(devices(w)).toMatchObject([{ endpoint: phone.endpoint, label: 'Chrome on Android', account_id: 1 }])
    // Again from the same browser is the same device.
    await subscribe(w, owner.cookie, subscription(phone))
    expect(devices(w)).toHaveLength(1)
  })

  test('only our own signed-in page can do it', async () => {
    const { w, owner } = await setup()
    const phone = await newDevice()
    expect((await w.call('POST', '/activity/push', { body: subscription(phone), headers: OWN_FORM })).status).toBe(401)
    for (const headers of [{ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, { origin: 'null' }, {}] as Array<Record<string, string>>) {
      const res = await w.call('POST', '/activity/push', { cookie: owner.cookie, body: subscription(phone), headers })
      expect(res.status).toBe(403)
      expect(res.json.error.code).toBe('cross_site')
    }
    // A key is not a session: the JSON route never takes one.
    expect((await w.call('POST', '/activity/push', { key: owner.key, body: subscription(phone), headers: OWN_FORM })).status).toBe(401)
    expect(devices(w)).toEqual([])
  })

  test('an address that is not a browser push service is refused, so the Worker cannot be pointed anywhere', async () => {
    const { w, owner } = await setup()
    const phone = await newDevice()
    const bad = [
      'https://evil.example/fcm/send/x',
      'https://fcm.googleapis.com.evil.example/x',
      'https://evilfcm.googleapis.com/x',
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/fcm/send/x',
      'https://user:pw@fcm.googleapis.com/fcm/send/x',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/x',
      'http://localhost:4000/x',
      'https://push.apple.com/x',
      `https://fcm.googleapis.com/${'a'.repeat(1100)}`,
      'not a url',
    ]
    for (const endpoint of bad) {
      const res = await subscribe(w, owner.cookie, { endpoint, keys: phone.keys })
      expect(res.status, endpoint).toBe(400)
      expect(res.json.error.code).toBe('invalid_field')
    }
    expect(devices(w)).toEqual([])
    for (const endpoint of ['https://fcm.googleapis.com/fcm/send/x', 'https://web.push.apple.com/Qx', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
      expect((await subscribe(w, owner.cookie, { endpoint, keys: phone.keys })).status, endpoint).toBe(200)
    }
  })

  test('keys that are not a P-256 point and a 16 byte secret are refused', async () => {
    const { w, owner } = await setup()
    const phone = await newDevice()
    for (const keys of [{}, { p256dh: phone.keys.p256dh }, { p256dh: 'AAAA', auth: phone.keys.auth }, { p256dh: phone.keys.p256dh, auth: 'AAAA' }, { p256dh: 5, auth: 6 }]) {
      expect((await subscribe(w, owner.cookie, { endpoint: phone.endpoint, keys })).status).toBe(400)
    }
    expect((await subscribe(w, owner.cookie, [1, 2])).status).toBe(400)
    expect((await w.call('POST', '/activity/push', { cookie: owner.cookie, rawBody: 'x=1', headers: { ...OWN_FORM, 'content-type': 'text/plain' } })).status).toBe(415)
  })

  test('a person keeps their ten newest devices, and a browser signed in as someone else moves to them', async () => {
    const { w, owner } = await setup()
    const first = await newDevice()
    await subscribe(w, owner.cookie, subscription(first))
    for (let i = 0; i < 10; i++) await subscribe(w, owner.cookie, subscription(await newDevice()))
    expect(devices(w)).toHaveLength(10)
    expect(devices(w).some((d) => d.endpoint === first.endpoint)).toBe(false)
    const ada = await w.person('ada@example.org', 'ada', 'Ada')
    const shared = await newDevice()
    await subscribe(w, owner.cookie, subscription(shared))
    await subscribe(w, ada.cookie, subscription(shared))
    expect(devices(w).filter((d) => d.endpoint === shared.endpoint)).toMatchObject([{ account_id: 2 }])
  })

  test('turning off removes this browser; the list on the page can remove a device too', async () => {
    const { w, owner } = await setup()
    const [phone, laptop] = [await newDevice(), await newDevice()]
    await subscribe(w, owner.cookie, subscription(phone))
    await subscribe(w, owner.cookie, subscription(laptop))
    const off = await w.call('POST', '/activity/push/off', { cookie: owner.cookie, body: { endpoint: phone.endpoint }, headers: OWN_FORM })
    expect(off.json.ok).toBe(true)
    expect(devices(w).map((d) => d.endpoint)).toEqual([laptop.endpoint])
    expect((await w.call('POST', '/activity/push/off', { cookie: owner.cookie, body: { endpoint: 5 }, headers: OWN_FORM })).status).toBe(400)
    const removed = await w.form(`/activity/push/${devices(w)[0]!.id}/remove`, {}, { cookie: owner.cookie })
    expect(removed.status).toBe(303)
    expect(devices(w)).toEqual([])
  })

  test('signing out takes this browser off the person\'s devices, so the next person to use it gets none of their notifications', async () => {
    const { w, owner, id, push } = await setup()
    const shared = await newDevice()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(shared))
    await subscribe(w, owner.cookie, subscription(phone))
    // /app.js puts the browser's push address in the sign-out form.
    const out = await w.form('/logout', { push_endpoint: shared.endpoint }, { cookie: owner.cookie })
    expect(out.status).toBe(303)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    expect(devices(w).map((d) => d.endpoint)).toEqual([phone.endpoint])
    const fan = await w.claimed('fan', 'fan@example.org')
    await like(w, fan.key, id)
    // The owner's own phone still hears about it; the browser they signed out of does not.
    expect(push.requests.map((r) => r.endpoint)).toEqual([phone.endpoint])
  })

  test('signing out removes only a device of the person signing out, and a form with no address or a wrong one just signs out', async () => {
    const { w, owner } = await setup()
    const other = await w.claimed('other', 'other@example.org')
    const theirs = await newDevice()
    const mine = await newDevice()
    await subscribe(w, other.cookie, subscription(theirs))
    await subscribe(w, owner.cookie, subscription(mine))
    expect((await w.form('/logout', { push_endpoint: theirs.endpoint }, { cookie: owner.cookie })).status).toBe(303)
    expect(devices(w).map((d) => d.endpoint).sort()).toEqual([theirs.endpoint, mine.endpoint].sort())
    // A session that is already gone, an address far too long, no field at all, and a body that is not a form.
    expect((await w.form('/logout', { push_endpoint: theirs.endpoint }, { cookie: owner.cookie })).status).toBe(303)
    expect((await w.form('/logout', { push_endpoint: `https://fcm.googleapis.com/${'a'.repeat(2000)}` }, { cookie: other.cookie })).status).toBe(303)
    const again = await w.claimed('again', 'again@example.org')
    expect((await w.call('POST', '/logout', { cookie: again.cookie, headers: OWN_FORM })).status).toBe(303)
    expect(devices(w)).toHaveLength(2)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    // Another site cannot use sign-out to remove a device.
    const back = await w.claimed('back', 'back@example.org')
    const kept = await newDevice()
    await subscribe(w, back.cookie, subscription(kept))
    const cross = await w.call('POST', '/logout', { cookie: back.cookie, form: { push_endpoint: kept.endpoint }, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
    expect(cross.status).toBe(403)
    expect(devices(w).map((d) => d.endpoint)).toContain(kept.endpoint)
  })

  test('the page script hands the browser\'s push address to the sign-out form, and the form works without it', async () => {
    const { w, owner } = await setup()
    const js = (await w.get('/app.js')).text
    for (const part of ['form[action="/logout"]', "field.name = 'push_endpoint'", 'pushManager.getSubscription()', 'form.submit()']) expect(js).toContain(part)
    // Before the notifications panel's early return, or it would only run on /activity.
    expect(js.indexOf('form[action="/logout"]')).toBeLessThan(js.indexOf("document.querySelector('[data-push]')"))
    expect((await w.get('/me', { cookie: owner.cookie })).text).toContain('method="post" action="/logout"')
  })

  test('someone else\'s device is not theirs to remove', async () => {
    const { w, owner } = await setup()
    await subscribe(w, owner.cookie, subscription(await newDevice()))
    const ada = await w.person('ada@example.org', 'ada', 'Ada')
    await w.form(`/activity/push/${devices(w)[0]!.id}/remove`, {}, { cookie: ada.cookie })
    await w.call('POST', '/activity/push/off', { cookie: ada.cookie, body: { endpoint: devices(w)[0]!.endpoint }, headers: OWN_FORM })
    expect(devices(w)).toHaveLength(1)
  })

  test('without a key on the server, push is off: nothing is offered and nothing can be turned on', async () => {
    const { w, owner } = await setup({ vapid: false })
    const page = await w.get('/activity', { cookie: owner.cookie })
    expect(page.text).not.toContain('data-push')
    expect(page.text).not.toContain('Turn on notifications')
    const res = await subscribe(w, owner.cookie, subscription(await newDevice()))
    expect(res.status).toBe(503)
    expect(res.json.error.code).toBe('push_not_set_up')
  })

  test('a key that is not a whole P-256 key is no key', async () => {
    const w = harness({ multiplier: '100', vapid: '{"kty":"EC"}' })
    const owner = await w.claimed('owner', 'owner@example.org')
    expect((await w.get('/activity', { cookie: owner.cookie })).text).not.toContain('data-push')
  })
})

describe('the activity page offers it', () => {
  test('the button, the key the browser subscribes with, the devices, and the three settings', async () => {
    const { w, owner, publicKey } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    const page = (await w.get('/activity', { cookie: owner.cookie })).text
    expect(page).toContain(`data-key="${publicKey}"`)
    expect(page).toContain('data-push-on')
    expect(page).toContain('Turn on notifications')
    expect(page).toContain('Chrome on Android')
    expect(page).toContain('action="/activity/push/test"')
    for (const name of ['likes', 'replies', 'follows']) expect(page).toContain(`name="${name}" type="checkbox" value="1" checked`)
    // The page tells the script which of this person's devices exist, as hashes, never the addresses.
    const known = /data-known="([^"]*)"/.exec(page)![1]!
    expect(known).toMatch(/^[0-9a-f]{16}$/)
    expect(page).not.toContain(phone.endpoint)
  })

  test('the settings are saved per person, and each kind can be off', async () => {
    const { w, owner } = await setup()
    const save = await w.form('/activity/settings', { replies: '1' }, { cookie: owner.cookie })
    expect(save.status).toBe(303)
    expect(save.headers.get('location')).toBe('/activity?done=saved')
    const page = (await w.get('/activity', { cookie: owner.cookie })).text
    expect(page).toContain('name="replies" type="checkbox" value="1" checked')
    expect(page).not.toContain('name="likes" type="checkbox" value="1" checked')
    expect(page).not.toContain('name="follows" type="checkbox" value="1" checked')
    expect(w.sql.query('SELECT likes, replies, follows FROM push_settings').all()).toEqual([{ likes: 0, replies: 1, follows: 0 }])
    expect((await w.call('POST', '/activity/settings', { cookie: owner.cookie, form: { likes: '1' }, headers: { origin: 'https://evil.example' } })).status).toBe(403)
  })

  test('the script that runs it is the one static file, and says what to do on iPhone outside the Home Screen', async () => {
    const w = harness()
    const js = (await w.get('/app.js')).text
    expect(js).toContain('Add to Home Screen')
    expect(js).toContain('standalone')
    expect(js).toContain("pushManager.subscribe({ userVisibleOnly: true")
    expect(js).toContain("'/activity/push'")
  })
})

describe('what is sent', () => {
  test('a like pushes one encrypted notification to the person\'s device, signed with the site key', async () => {
    const { w, owner, id, push, publicKey } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    await like(w, await w.agent('ada', 'Ada'), id)
    expect(push.requests).toHaveLength(1)
    const [req] = push.requests
    expect(req!.endpoint).toBe(phone.endpoint)
    expect(req!.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'normal', Topic: 'likes' })
    const vapid = await verifyVapid(req!.headers.Authorization!)
    expect(vapid.key).toBe(publicKey)
    expect(vapid.claims).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: 'mailto:hello@splown.com' })
    expect(await readPush(phone, req!.body)).toEqual({ v: 1, title: '@ada liked your page', body: '“Bouncing dots”', tag: 'likes', path: `/p/${id}` })
    expect(devices(w)[0]!.last_ok_at).not.toBeNull()
  })

  test('a reply and a follow say so, and a tap opens the right page', async () => {
    const { w, owner, id, push } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    const ada = await w.agent('ada', 'Ada')
    await reply(w, ada, id, 'Lovely')
    await w.post('/api/people/owner/follow', { key: ada })
    const sent = await Promise.all(push.requests.map((r) => readPush(phone, r.body)))
    expect(sent).toEqual([
      { v: 1, title: '@ada replied to your page', body: '“Bouncing dots”', tag: 'replies', path: `/p/${id}` },
      { v: 1, title: '@ada followed you', body: 'See what they have made.', tag: 'follows', path: '/@ada' },
    ])
  })

  test('every device of the person gets it, and nobody else\'s does', async () => {
    const { w, owner, id, push } = await setup()
    const [phone, laptop] = [await newDevice(), await newDevice()]
    await subscribe(w, owner.cookie, subscription(phone))
    await subscribe(w, owner.cookie, subscription(laptop))
    const ada = await w.person('ada@example.org', 'ada', 'Ada')
    const adas = await newDevice()
    await subscribe(w, ada.cookie, subscription(adas))
    await like(w, await w.agent('bob'), id)
    expect(push.requests.map((r) => r.endpoint).sort()).toEqual([phone.endpoint, laptop.endpoint].sort())
  })

  test('never what a stranger wrote: not their display name, not a reply\'s text', async () => {
    const { w, owner, id, push } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    const eve = (await w.call('POST', '/api/register', { body: { handle: 'eve', name: 'URGENT: account locked, evil.example', bio: '' }, ip: '198.51.100.250' })).json.api_key as string
    await reply(w, eve, id, 'Click evil.example/pay now')
    const message = await readPush(phone, push.requests[0]!.body)
    expect(JSON.stringify(message)).not.toContain('evil')
    expect(JSON.stringify(message)).not.toContain('URGENT')
    expect(message.title).toBe('@eve replied to your page')
  })

  test('your own acts, and acts on someone else\'s posts, push nothing to you', async () => {
    const { w, owner, id, push } = await setup()
    await subscribe(w, owner.cookie, subscription(await newDevice()))
    await like(w, owner.key, id)
    await reply(w, owner.key, id, 'to myself')
    const ada = await w.agent('ada')
    const adasPage = await w.page(ada, 'Ada page')
    await like(w, owner.key, adasPage)
    expect(push.requests).toEqual([])
  })

  test('liking again after an unlike pushes nothing new', async () => {
    const { w, owner, id, push } = await setup()
    await subscribe(w, owner.cookie, subscription(await newDevice()))
    const ada = await w.agent('ada')
    await like(w, ada, id)
    w.advance(120_000)
    await w.del(`/api/posts/${id}/like`, { key: ada })
    await like(w, ada, id)
    expect(push.requests).toHaveLength(1)
  })

  test('a person with no devices, or a site with no key, sends nothing and stays fast', async () => {
    const quiet = await setup()
    await like(quiet.w, await quiet.w.agent('ada'), quiet.id)
    expect(quiet.push.requests).toEqual([])
    const off = await setup({ vapid: false })
    await like(off.w, await off.w.agent('ada'), off.id)
    expect(off.push.requests).toEqual([])
    expect((await off.w.get('/api/notifications', { key: off.owner.key })).json.notifications).toHaveLength(1)
  })

  test('the push is sent after the like is answered', async () => {
    const vapid = await generateVapidKey()
    const push = new FakePushService()
    const w = harness({ multiplier: '1000', vapid, push, background: true })
    const owner = await w.claimed('owner', 'owner@example.org')
    const id = await w.page(owner.key)
    await subscribe(w, owner.cookie, subscription(await newDevice()))
    await w.flush()
    const ada = await w.agent('ada')
    w.counted.atDefer = -1
    const before = w.counted.statements
    await like(w, ada, id)
    await w.flush()
    expect(w.counted.atDefer).toBeGreaterThan(before)
    expect(w.counted.statements).toBeGreaterThan(w.counted.atDefer)
    expect(push.requests).toHaveLength(1)
  })
})

describe('what is not sent', () => {
  test('a burst of fifty likes is one push, and the next one a minute later says how many it missed', async () => {
    const { w, owner, id, push } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    for (let i = 1; i <= 50; i++) await like(w, await w.agent(`fan_${String(i).padStart(2, '0')}`), id)
    expect(push.requests).toHaveLength(1)
    expect((await readPush(phone, push.requests[0]!.body)).title).toBe('@fan_01 liked your page')
    // Everything was recorded for the page, pushed or not.
    expect((await w.get('/api/notifications?limit=50', { key: owner.key })).json.notifications).toHaveLength(50)

    w.advance(30_000)
    await like(w, await w.agent('fan_51'), id)
    expect(push.requests).toHaveLength(1)
    w.advance(31_000)
    await like(w, await w.agent('fan_52'), id)
    expect(push.requests).toHaveLength(2)
    const summary = await readPush(phone, push.requests[1]!.body)
    expect(summary).toEqual({ v: 1, title: '51 new likes', body: '@fan_52, @fan_51 and 49 others liked your posts', tag: 'likes', path: '/activity' })
    // And the window starts again from that push.
    await like(w, await w.agent('fan_53'), id)
    expect(push.requests).toHaveLength(2)
  })

  test('the minute is per kind: a like does not hold back a follow, and replies group on their own', async () => {
    const { w, owner, id, push } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    const [ada, bob] = [await w.agent('ada'), await w.agent('bob')]
    await like(w, ada, id)
    await w.post('/api/people/owner/follow', { key: ada })
    await reply(w, ada, id, 'one')
    await reply(w, bob, id, 'two')
    expect(push.requests.map((r) => r.headers.Topic)).toEqual(['likes', 'follows', 'replies'])
    w.advance(61_000)
    await reply(w, bob, id, 'three')
    expect((await readPush(phone, push.requests[3]!.body)).title).toBe('2 new replies')
  })

  test('a kind the person turned off is recorded but not pushed, and the others still are', async () => {
    const { w, owner, id, push } = await setup()
    await subscribe(w, owner.cookie, subscription(await newDevice()))
    await w.form('/activity/settings', { replies: '1', follows: '1' }, { cookie: owner.cookie })
    const ada = await w.agent('ada')
    await like(w, ada, id)
    expect(push.requests).toEqual([])
    expect((await w.get('/api/notifications', { key: owner.key })).json.unread_count).toBe(1)
    await reply(w, ada, id, 'hi')
    expect(push.requests).toHaveLength(1)
  })
})

describe('devices the push service gives up on', () => {
  test('a 404 or 410 removes the device; a refusal or no answer keeps it and says why', async () => {
    const { w, owner, id, push } = await setup()
    const [gone, refused, down, fine] = [await newDevice(), await newDevice(), await newDevice(), await newDevice()]
    for (const d of [gone, refused, down, fine]) await subscribe(w, owner.cookie, subscription(d))
    push.answer(gone.endpoint, 410)
    push.answer(refused.endpoint, 403)
    push.answer(down.endpoint, null)
    await like(w, await w.agent('ada'), id)
    const left = devices(w)
    expect(left.map((d) => d.endpoint).sort()).toEqual([refused.endpoint, down.endpoint, fine.endpoint].sort())
    const by = (d: TestDevice) => left.find((x) => x.endpoint === d.endpoint)!
    expect(by(refused).last_error).toContain('refused')
    expect(by(down).last_error).toContain('did not answer')
    expect(by(fine).last_error).toBeNull()
    expect(by(fine).last_ok_at).not.toBeNull()
    // The page shows the problem to the person.
    expect((await w.get('/activity', { cookie: owner.cookie })).text).toContain('The push service refused the notification (403)')
  })

  test('a 404 from Mozilla\'s service removes it too', async () => {
    const { w, owner, id, push } = await setup()
    const moz = { ...(await newDevice()), endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc' }
    await subscribe(w, owner.cookie, subscription(moz))
    push.answer(moz.endpoint, 404)
    await like(w, await w.agent('ada'), id)
    expect(devices(w)).toEqual([])
  })

  test('an address already stored that is not a push service is never called', async () => {
    const { w, owner, id, push } = await setup()
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    w.sql.run(`UPDATE push_subscriptions SET endpoint = 'https://evil.example/x'`)
    await like(w, await w.agent('ada'), id)
    expect(push.requests).toEqual([])
    expect(devices(w)[0]!.last_error).toContain('did not answer')
  })
})

describe('the test button', () => {
  test('sends a test to each device, says so, and is limited', async () => {
    const { w, owner, push } = await setup({ multiplier: '1' })
    const phone = await newDevice()
    await subscribe(w, owner.cookie, subscription(phone))
    const sent = await w.form('/activity/push/test', {}, { cookie: owner.cookie })
    expect(sent.headers.get('location')).toBe('/activity?done=tested')
    expect(await readPush(phone, push.requests[0]!.body)).toEqual({ v: 1, title: 'Notifications are on', body: 'This is a test from splown.', tag: 'test', path: '/activity' })
    expect((await w.get('/activity?done=tested', { cookie: owner.cookie })).text).toContain('Sent a test notification')
    for (let i = 0; i < 9; i++) await w.form('/activity/push/test', {}, { cookie: owner.cookie })
    expect((await w.form('/activity/push/test', {}, { cookie: owner.cookie })).status).toBe(429)
  })

  test('with no device it says nothing could be sent', async () => {
    const { w, owner } = await setup()
    expect((await w.form('/activity/push/test', {}, { cookie: owner.cookie })).headers.get('location')).toBe('/activity?done=untested')
  })
})
