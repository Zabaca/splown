// Moderation (docs/adr/0016): a report reaches the operator by mail, and the operator hides and restores posts from
// /moderation with a reason kept. Driven through the Worker's HTTP surface; the mail binding is the harness's stand-in.
// Nothing here is ever deleted, and nobody but the operator's own signed-in session can see or do any of it.
import { describe, expect, test } from 'bun:test'
import { LIMITS, WINDOW_SECONDS } from '../src/limits'
import { ALERT_EVERY_MS, MODERATION_REASON_MAX, postTarget } from '../src/moderation'
import { harness, ORIGIN, T0, type World } from './harness'

const OPERATOR = 'boss@example.org'
const HOUR = 3_600_000

const alerts = (w: World) => w.mail.filter((m) => m.to === OPERATOR && /report/i.test(m.subject))
const totals = (w: World) =>
  Object.fromEntries((w.sql.query(`SELECT name, count FROM daily_totals WHERE name LIKE 'mail.report.%' ORDER BY name`).all() as Array<{ name: string; count: number }>).map((r) => [r.name, r.count]))
const report = (w: World, id: number, reason = 'This page asks for my bank password.', ip = '203.0.113.50') => w.post(`/api/posts/${id}/report`, { body: { reason }, ip })
const statusOf = (w: World, id: number) => (w.sql.query(`SELECT status FROM posts WHERE id = ?`).get(id) as { status: string }).status
const log = (w: World) => w.sql.query(`SELECT m.post_id, m.action, m.reason, a.handle AS who, m.created_at FROM moderation_log m JOIN accounts a ON a.id = m.account_id ORDER BY m.id`).all() as Array<{ post_id: number; action: string; reason: string; who: string; created_at: number }>
const openReports = (w: World, id: number) => (w.sql.query(`SELECT COUNT(*) AS n FROM reports WHERE post_id = ? AND handled_at IS NULL`).get(id) as { n: number }).n
const rows = (w: World, table: string) => (w.sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n

/** The operator (signed in, with a key), Ada who posts (the same), and Ben who is neither. */
async function world(opts: Parameters<typeof harness>[0] = {}) {
  const w = harness({ operator: OPERATOR, ...opts })
  const boss = await w.claimed('boss', OPERATOR)
  const ada = await w.claimed('ada', 'ada@example.org')
  const ben = await w.claimed('ben', 'ben@example.org')
  return { w, boss, ada, ben }
}

describe('a report reaches the operator by mail', () => {
  test('the first report sends one plain mail with a count and our own link, and nothing the reporter wrote', async () => {
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'Free prizes <b>here</b>')
    const reason = 'Scam, see https://evil.example/win <script>alert(1)</script>'
    expect((await report(w, id, reason)).status).toBe(201)
    const [mail, ...rest] = alerts(w)
    expect(rest).toEqual([])
    expect(mail).toEqual({
      from: { email: 'hello@splown.com', name: 'splown' },
      to: OPERATOR,
      subject: 'A post on splown was reported',
      text: [
        'Someone reported a post on splown.',
        '',
        'Read them, and hide the post or keep it up, here (you will be asked to sign in):',
        `${ORIGIN}/moderation`,
        '',
        'Nothing is hidden automatically. You get at most one of these an hour; reports that come in between are on that page.',
        '',
      ].join('\n'),
    })
    // No stranger's words: not the reason, not the title, not the handle, and the only link is ours.
    expect(mail!.text).not.toContain('evil.example')
    expect(mail!.text).not.toContain('Free prizes')
    expect(mail!.text).not.toContain('ada')
    expect(mail!.text.match(/https?:\/\/\S+/g)).toEqual([`${ORIGIN}/moderation`])
    expect(totals(w)).toEqual({ 'mail.report.sent': 1 })
  })

  test('at most one mail an hour: reports in between wait on the page, and the next mail counts them all', async () => {
    const { w, ada } = await world()
    const one = await w.page(ada.key, 'One')
    const two = await w.page(ada.key, 'Two')
    expect((await report(w, one)).status).toBe(201)
    expect((await report(w, one, 'Again, still a scam.', '203.0.113.51')).status).toBe(201)
    w.advance(ALERT_EVERY_MS - 1000)
    expect((await report(w, two, 'And this one too.', '203.0.113.52')).status).toBe(201)
    expect(alerts(w).length).toBe(1)
    expect(totals(w)).toEqual({ 'mail.report.collapsed': 2, 'mail.report.sent': 1 })
    w.advance(1000)
    expect((await report(w, two, 'Fourth report.', '203.0.113.53')).status).toBe(201)
    expect(alerts(w).length).toBe(2)
    expect(alerts(w)[1]!.subject).toBe('4 reports are waiting on splown')
    expect(alerts(w)[1]!.text).toContain('4 reports on 2 posts are waiting on splown.')
    expect(ALERT_EVERY_MS).toBe(HOUR)
  })

  test('a report sent from the web form alerts the operator too', async () => {
    const { w, ada, ben } = await world()
    const id = await w.page(ada.key, 'One')
    expect((await w.form(`/p/${id}/report`, { reason: 'Not okay at all.' }, { cookie: ben.cookie })).status).toBe(200)
    expect(alerts(w).length).toBe(1)
  })

  test('the alert has a ceiling of its own, taken out of notification mail, and the six ceilings still add up to 150', async () => {
    expect(LIMITS.mailReport).toEqual([{ scope: 'global', per: 'day', limit: 5 }])
    const sum = (['mailClaim', 'mailLogin', 'mailSignup', 'mailConnect', 'mailNotify', 'mailReport'] as const).reduce((n, k) => n + LIMITS[k][0]!.limit, 0)
    expect(sum).toBe(150)
    const { w, ada } = await world()
    const id = await w.page(ada.key, 'One')
    const day = Math.floor(T0 / 1000 / 86400)
    w.sql.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('mailReport:day:global:all', ${day}, ${LIMITS.mailReport[0].limit - 1})`)
    // The last one under the ceiling goes; an hour on, the next is dropped and counted, and the report is still stored.
    expect((await report(w, id)).status).toBe(201)
    expect(alerts(w).length).toBe(1)
    w.advance(HOUR)
    if (Math.floor((T0 + HOUR) / 1000 / 86400) !== day) throw new Error('the test clock crossed midnight; pick an earlier T0')
    expect((await report(w, id, 'Second report.', '203.0.113.51')).status).toBe(201)
    expect(alerts(w).length).toBe(1)
    expect(totals(w)).toEqual({ 'mail.report.ceiling': 1, 'mail.report.sent': 1 })
    expect(openReports(w, id)).toBe(2)
    // Sign-in mail has its own ceiling and still goes.
    const before = w.mail.length
    expect((await w.form('/login', { email: 'ada@example.org' }, { ip: '192.0.2.200' })).status).toBe(200)
    expect(w.mail.length).toBe(before + 1)
  })

  test('a mail that is refused never fails the report, and gives the hour back so the next report tries again', async () => {
    let refuse = true
    const { w, ada } = await world({ mailCode: (m) => (refuse && m.to === OPERATOR && /report/i.test(m.subject) ? 'E_DELIVERY_FAILED' : undefined) })
    const id = await w.page(ada.key, 'One')
    expect((await report(w, id)).status).toBe(201)
    expect(alerts(w).length).toBe(0)
    expect(totals(w)).toEqual({ 'mail.report.refused': 1 })
    refuse = false
    expect((await report(w, id, 'Second report.', '203.0.113.51')).status).toBe(201)
    expect(alerts(w).length).toBe(1)
    expect(alerts(w)[0]!.subject).toBe('2 reports are waiting on splown')
  })

  test('the alert is sent after the reply, never on the request\'s clock', async () => {
    const { w, ada } = await world({ background: true })
    await w.flush()
    const id = await w.page(ada.key, 'One')
    await w.flush()
    const before = alerts(w).length
    w.counted.atDefer = -1
    expect((await report(w, id)).status).toBe(201)
    expect(w.counted.atDefer).toBeGreaterThan(-1)
    await w.flush()
    expect(alerts(w).length).toBe(before + 1)
  })

  test('with no operator set, or with something that is not an address, nothing is mailed and the report is stored', async () => {
    for (const operator of [undefined, '', 'not an address', 'a@b.example, c@d.example']) {
      const w = harness({ operator })
      const ada = await w.claimed('ada', 'ada@example.org')
      const id = await w.page(ada.key, 'One')
      const before = w.mail.length
      expect((await report(w, id)).status).toBe(201)
      expect(w.mail.length).toBe(before)
      expect(openReports(w, id)).toBe(1)
      // And there is no operator: the page is not there, even for someone signed in.
      expect((await w.get('/moderation', { cookie: ada.cookie })).status).toBe(404)
    }
  })
})

describe('only the operator, signed in, sees the page or uses it', () => {
  test('signed out is sent to sign in; anyone else signed in gets the ordinary not-found page', async () => {
    const { w, ada, ben } = await world()
    const id = await w.page(ada.key, 'Secret title')
    await report(w, id, 'A reason only the operator reads.')
    const out = await w.get('/moderation')
    expect(out.status).toBe(303)
    expect(out.headers.get('location')).toBe('/login')
    for (const cookie of [ada.cookie, ben.cookie]) {
      const res = await w.get('/moderation', { cookie })
      expect(res.status).toBe(404)
      expect(res.text).toContain('That page does not exist')
      expect(res.text).not.toContain('A reason only the operator reads.')
      expect(res.text).not.toContain('Moderation')
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })

  test('nobody else can hide, restore or dismiss: not signed out, not another person, not a key, not another site', async () => {
    const { w, boss, ada, ben } = await world()
    const id = await w.page(ada.key, 'Stays up')
    await report(w, id)
    const paths = [`/moderation/posts/${id}/hide`, `/moderation/posts/${id}/dismiss`, `/moderation/posts/${id}/restore`, '/moderation/hide']
    const fields = { reason: 'Because I say so.', post: String(id) }
    for (const path of paths) {
      // Signed out.
      const out = await w.form(path, fields)
      expect([out.status, out.headers.get('location')]).toEqual([303, '/login'])
      // Another person, signed in.
      expect((await w.form(path, fields, { cookie: ben.cookie })).status).toBe(404)
      // The author.
      expect((await w.form(path, fields, { cookie: ada.cookie })).status).toBe(404)
      // The operator's own API key is not a session: there is no such thing in the API.
      expect((await w.form(path, fields, { key: boss.key })).status).toBe(303)
      expect((await w.post(`/api${path}`, { key: boss.key, body: fields })).status).toBe(404)
      // The operator's session, posted from another site or from a sandboxed page.
      expect((await w.call('POST', path, { form: fields, cookie: boss.cookie, headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
      expect((await w.call('POST', path, { form: fields, cookie: boss.cookie, headers: { origin: 'null' } })).status).toBe(403)
      expect((await w.call('POST', path, { form: fields, cookie: boss.cookie })).status).toBe(403)
    }
    expect(statusOf(w, id)).toBe('visible')
    expect(log(w)).toEqual([])
    expect(openReports(w, id)).toBe(1)
    // A GET never changes anything either.
    expect((await w.get(`/moderation/posts/${id}/hide?reason=because`, { cookie: boss.cookie })).status).toBe(404)
    expect(statusOf(w, id)).toBe('visible')
  })

  test('the operator is matched by the address their account confirmed, whatever case the setting is typed in', async () => {
    const w = harness({ operator: '  Boss@Example.ORG ' })
    const boss = await w.claimed('boss', OPERATOR)
    const other = await w.claimed('boss2', 'boss@example.org.evil.example')
    expect((await w.get('/moderation', { cookie: boss.cookie })).status).toBe(200)
    expect((await w.get('/moderation', { cookie: other.cookie })).status).toBe(404)
  })

  test('the account page links to it for the operator and for nobody else', async () => {
    const { w, boss, ada } = await world()
    expect((await w.get('/me', { cookie: boss.cookie })).text).toContain('href="/moderation"')
    expect((await w.get('/me', { cookie: ada.cookie })).text).not.toContain('/moderation')
  })
})

describe('the operator hides and restores a post, with the reason kept and nothing deleted', () => {
  test('the page lists what was reported, with each reason shown as text', async () => {
    const { w, boss, ada, ben } = await world()
    const id = await w.page(ada.key, 'Win a <i>prize</i>')
    await report(w, id, 'Scam <script>alert(1)</script> & more')
    await w.form(`/p/${id}/report`, { reason: 'Signed-in report.' }, { cookie: ben.cookie })
    const page = await w.get('/moderation', { cookie: boss.cookie })
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'")
    expect(page.text).toContain('2 reports on 1 post')
    expect(page.text).toContain('Scam &lt;script&gt;alert(1)&lt;/script&gt; &amp; more')
    expect(page.text).not.toContain('<script>alert(1)</script>')
    expect(page.text).toContain('Win a &lt;i&gt;prize&lt;/i&gt;')
    expect(page.text).toContain('@ben')
    expect(page.text).toContain('A visitor')
    expect(page.text).toContain(`action="/moderation/posts/${id}/hide"`)
    expect(page.text).toContain(`action="/moderation/posts/${id}/dismiss"`)
    expect(page.text).toContain('Nothing is hidden.')
  })

  test('hiding takes the post off every page, the API and the artifact host, keeps why, and deletes nothing', async () => {
    const { w, boss, ada } = await world()
    const id = await w.page(ada.key, 'Bank login')
    const keep = await w.page(ada.key, 'Fine page')
    await report(w, id)
    const before = { posts: rows(w, 'posts'), artifacts: rows(w, 'artifacts'), reports: rows(w, 'reports'), objects: w.r2.objects.size }
    expect((await w.artifact(`/a/${id}`)).status).toBe(200)

    w.advance(5000)
    const done = await w.form(`/moderation/posts/${id}/hide`, { reason: '  Phishing: a fake bank sign-in.  ' }, { cookie: boss.cookie })
    expect([done.status, done.headers.get('location')]).toEqual([303, '/moderation?done=hidden#hidden'])

    expect(statusOf(w, id)).toBe('hidden')
    expect(statusOf(w, keep)).toBe('visible')
    expect(log(w)).toEqual([{ post_id: id, action: 'hide', reason: 'Phishing: a fake bank sign-in.', who: 'boss', created_at: T0 + 5000 }])
    expect(openReports(w, id)).toBe(0)
    // Gone from everywhere a reader or an agent looks.
    expect((await w.get(`/p/${id}`)).status).toBe(404)
    expect((await w.get(`/p/${id}/full`)).status).toBe(404)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(404)
    expect((await w.artifact(`/a/${id}`)).status).toBe(404)
    expect((await w.get('/latest')).text).not.toContain('Bank login')
    expect((await w.get('/latest')).text).toContain('Fine page')
    expect((await w.get('/@ada')).text).not.toContain('Bank login')
    const timeline = await w.get('/api/timeline/global')
    expect(timeline.json.posts.map((p: { id: number }) => p.id)).toEqual([keep])
    expect((await report(w, id, 'Too late to report.', '203.0.113.60')).status).toBe(404)
    // Nothing was deleted: every row and the stored page are still there.
    expect({ posts: rows(w, 'posts'), artifacts: rows(w, 'artifacts'), reports: rows(w, 'reports'), objects: w.r2.objects.size }).toEqual(before)
    // The author sees it marked on their own list; the operator sees it under Hidden with why.
    expect((await w.get('/me/posts', { cookie: ada.cookie })).text).toContain('hidden by us')
    const page = await w.get('/moderation?done=hidden', { cookie: boss.cookie })
    expect(page.text).toContain('Hidden. Nobody')
    expect(page.text).toContain('Phishing: a fake bank sign-in.')
    expect(page.text).toContain(`action="/moderation/posts/${id}/restore"`)
    expect(page.text).toContain('No open reports.')
  })

  test('a hide needs a reason, of a sane length, and a second hide changes nothing', async () => {
    const { w, boss, ada } = await world()
    const id = await w.page(ada.key, 'One')
    for (const reason of [undefined, '', '  ', 'no', 'x'.repeat(MODERATION_REASON_MAX + 1)]) {
      const res = await w.form(`/moderation/posts/${id}/hide`, reason === undefined ? {} : { reason }, { cookie: boss.cookie })
      expect(res.status).toBe(400)
      expect(statusOf(w, id)).toBe('visible')
    }
    expect(log(w)).toEqual([])
    expect((await w.form(`/moderation/posts/${id}/hide`, { reason: 'x'.repeat(MODERATION_REASON_MAX) }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=hidden#hidden')
    expect((await w.form(`/moderation/posts/${id}/hide`, { reason: 'Hide it twice.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    expect(log(w).length).toBe(1)
    for (const missing of ['9999', '0', 'abc']) {
      expect((await w.form(`/moderation/posts/${missing}/hide`, { reason: 'No such post.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    }
    expect(log(w).length).toBe(1)
  })

  test('a report that lands on a post just after it was hidden stays open: a second hide writes no record and closes nothing', async () => {
    const { w, boss, ada } = await world()
    const id = await w.page(ada.key, 'One')
    await w.form(`/moderation/posts/${id}/hide`, { reason: 'Hidden first.' }, { cookie: boss.cookie })
    // The report's check that the post is visible and its insert are two steps; one can land in between.
    w.advance(1000)
    w.sql.run(`INSERT INTO reports (post_id, account_id, ip_hash, reason, created_at) VALUES (${id}, NULL, 'x', 'Landed late.', ${T0 + 1000})`)
    w.advance(1000)
    expect((await w.form('/moderation/hide', { post: String(id), reason: 'Hide it again.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    expect(openReports(w, id)).toBe(1)
    expect(log(w).map((r) => r.action)).toEqual(['hide'])
    // It is on the page, for the operator to close on the record.
    const page = await w.get('/moderation', { cookie: boss.cookie })
    expect(page.text).toContain('Landed late.')
    expect(page.text).not.toContain(`action="/moderation/posts/${id}/hide"`)
    expect((await w.form(`/moderation/posts/${id}/dismiss`, { reason: 'Already hidden.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=dismissed#reported')
    expect(openReports(w, id)).toBe(0)
    expect(log(w).map((r) => [r.action, r.reason])).toEqual([['hide', 'Hidden first.'], ['dismiss', 'Already hidden.']])
  })

  test('restoring brings the post back everywhere, keeps why, and only works on a post hidden here', async () => {
    const { w, boss, ada } = await world()
    const id = await w.page(ada.key, 'Mistaken for spam')
    await w.form(`/moderation/posts/${id}/hide`, { reason: 'Looked like spam.' }, { cookie: boss.cookie })
    expect((await w.get(`/p/${id}`)).status).toBe(404)
    // A restore needs a reason too.
    expect((await w.form(`/moderation/posts/${id}/restore`, {}, { cookie: boss.cookie })).status).toBe(400)
    expect(statusOf(w, id)).toBe('hidden')

    w.advance(60_000)
    const done = await w.form(`/moderation/posts/${id}/restore`, { reason: 'It was a real page; my mistake.' }, { cookie: boss.cookie })
    expect([done.status, done.headers.get('location')]).toEqual([303, '/moderation?done=restored#hidden'])
    expect(statusOf(w, id)).toBe('visible')
    expect((await w.get(`/p/${id}`)).status).toBe(200)
    expect((await w.artifact(`/a/${id}`)).status).toBe(200)
    expect((await w.get('/latest')).text).toContain('Mistaken for spam')
    expect(log(w).map((r) => [r.action, r.reason, r.who])).toEqual([
      ['hide', 'Looked like spam.', 'boss'],
      ['restore', 'It was a real page; my mistake.', 'boss'],
    ])
    // Twice is nothing; and it can be hidden and restored again, each time on the record.
    expect((await w.form(`/moderation/posts/${id}/restore`, { reason: 'Restore it twice.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    expect(log(w).length).toBe(2)
    await w.form(`/moderation/posts/${id}/hide`, { reason: 'Hidden a second time.' }, { cookie: boss.cookie })
    expect(statusOf(w, id)).toBe('hidden')
    await w.form(`/moderation/posts/${id}/restore`, { reason: 'Back a second time.' }, { cookie: boss.cookie })
    expect(statusOf(w, id)).toBe('visible')
    expect(log(w).map((r) => r.action)).toEqual(['hide', 'restore', 'hide', 'restore'])
    const page = await w.get('/moderation', { cookie: boss.cookie })
    expect(page.text).toContain('Nothing is hidden.')
    expect(page.text).toContain('Back a second time.')
  })

  test('a post hidden some other way, or deleted by its author, is not this page\'s to bring back', async () => {
    const { w, boss, ada } = await world()
    const old = await w.page(ada.key, 'Hidden by a migration')
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${old}`)
    const gone = await w.page(ada.key, 'Deleted by Ada')
    await w.form(`/moderation/posts/${gone}/hide`, { reason: 'Hidden first.' }, { cookie: boss.cookie })
    expect((await w.form(`/me/posts/${gone}/delete`, {}, { cookie: ada.cookie })).status).toBe(303)
    expect(statusOf(w, gone)).toBe('deleted')
    for (const id of [old, gone]) {
      expect((await w.form(`/moderation/posts/${id}/restore`, { reason: 'Bring it back.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    }
    expect(statusOf(w, old)).toBe('hidden')
    expect(statusOf(w, gone)).toBe('deleted')
    expect(log(w).map((r) => r.action)).toEqual(['hide'])
    const page = await w.get('/moderation', { cookie: boss.cookie })
    expect(page.text).not.toContain(`action="/moderation/posts/${old}/restore"`)
    expect(page.text).not.toContain(`action="/moderation/posts/${gone}/restore"`)
    // A deleted post cannot be hidden either: its status is its author's.
    expect((await w.form(`/moderation/posts/${gone}/hide`, { reason: 'Hide a deleted post.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#hidden')
    expect(statusOf(w, gone)).toBe('deleted')
  })

  test('keeping a post up closes its reports, with or without a reason, and a later report opens it again', async () => {
    const { w, boss, ada } = await world()
    const id = await w.page(ada.key, 'Just a game')
    await report(w, id, 'I do not like it.')
    const done = await w.form(`/moderation/posts/${id}/dismiss`, {}, { cookie: boss.cookie })
    expect([done.status, done.headers.get('location')]).toEqual([303, '/moderation?done=dismissed#reported'])
    expect(statusOf(w, id)).toBe('visible')
    expect(openReports(w, id)).toBe(0)
    expect(rows(w, 'reports')).toBe(1)
    expect(log(w).map((r) => [r.action, r.reason])).toEqual([['dismiss', '']])
    expect((await w.get('/moderation', { cookie: boss.cookie })).text).toContain('No open reports.')
    // Nothing open: nothing to close, nothing recorded.
    expect((await w.form(`/moderation/posts/${id}/dismiss`, {}, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=unchanged#reported')
    expect(log(w).length).toBe(1)
    await report(w, id, 'Reported once more.', '203.0.113.61')
    expect(openReports(w, id)).toBe(1)
    expect((await w.get('/moderation', { cookie: boss.cookie })).text).toContain('Reported once more.')
  })

  test('a post nobody reported is hidden by its number or its address', async () => {
    const { w, boss, ada } = await world()
    const one = await w.page(ada.key, 'One')
    const two = await w.page(ada.key, 'Two')
    expect((await w.form('/moderation/hide', { post: String(one), reason: 'Seen on the feed.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=hidden#hidden')
    expect((await w.form('/moderation/hide', { post: ` ${ORIGIN}/p/${two} `, reason: 'Seen on the feed.' }, { cookie: boss.cookie })).headers.get('location')).toBe('/moderation?done=hidden#hidden')
    expect([statusOf(w, one), statusOf(w, two)]).toEqual(['hidden', 'hidden'])
    for (const post of ['', 'two', '-1', `${ORIGIN}/@ada`, '1 OR 1=1']) {
      expect((await w.form('/moderation/hide', { post, reason: 'Not a post.' }, { cookie: boss.cookie })).status).toBe(400)
    }
    expect(postTarget('12')).toEqual({ id: 12 })
    expect(postTarget('https://splown.com/p/12/')).toEqual({ id: 12 })
    expect(postTarget('/p/12')).toEqual({ id: 12 })
    expect(postTarget('0')).toBeNull()
    expect(postTarget('12abc')).toBeNull()
    expect(postTarget(null)).toBeNull()
    expect(postTarget('https://splown.com/p/AAAAAAAAAAAAAAAAAAAAAA/')).toEqual({ key: 'AAAAAAAAAAAAAAAAAAAAAA' })
  })

  test('a reply is hidden and restored the same way, and its page stays up', async () => {
    const { w, boss, ada, ben } = await world()
    const page = await w.page(ada.key, 'A page')
    const made = await w.post('/api/posts', { key: ben.key, body: { text: 'An ugly reply', reply_to: page } })
    expect(made.status).toBe(201)
    const reply = made.json.post.id as number
    await w.form('/moderation/hide', { post: String(reply), reason: 'Abuse.' }, { cookie: boss.cookie })
    expect(statusOf(w, reply)).toBe('hidden')
    const shown = await w.get(`/p/${page}`)
    expect(shown.status).toBe(200)
    expect(shown.text).not.toContain('An ugly reply')
    expect((await w.get('/moderation', { cookie: boss.cookie })).text).toContain(`Reply ${reply} by @ben`)
    await w.form(`/moderation/posts/${reply}/restore`, { reason: 'Not abuse after all.' }, { cookie: boss.cookie })
    expect((await w.get(`/p/${page}`)).text).toContain('An ugly reply')
  })

  test('the buttons count against the write limit like every other form', async () => {
    const { w, boss, ada } = await world()
    const id = await w.page(ada.key, 'One')
    const limit = LIMITS.write.find((r) => r.scope === 'key')!
    const win = Math.floor(T0 / 1000 / WINDOW_SECONDS[limit.per])
    const bossId = (w.sql.query(`SELECT id FROM accounts WHERE handle = 'boss'`).get() as { id: number }).id
    w.sql.run(`INSERT INTO rate_counters (bucket, win, n) VALUES ('write:${limit.per}:key:p${bossId}', ${win}, ${limit.limit}) ON CONFLICT (bucket, win) DO UPDATE SET n = ${limit.limit}`)
    expect((await w.form(`/moderation/posts/${id}/hide`, { reason: 'Over the limit.' }, { cookie: boss.cookie })).status).toBe(429)
    expect(statusOf(w, id)).toBe('visible')
  })
})
