// Home, the ranked feed at `/`, with Latest and Following beside it; what the server records about reading; and the
// same order for agents. Through the Worker's HTTP surface, except where a stored row is the claim.
import { describe, expect, test } from 'bun:test'
import { harness, ORIGIN, type World } from './harness'
import { FOLLOWED, markOf, startOf, TOP, windowSql } from '../src/home'
import { applyMigration, openLocalD1 } from './local-d1'

const WELCOMED = 'splown_welcomed=1'
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** The post ids of a page's cards, in the order they are drawn. */
const cards = (text: string) => [...text.matchAll(/<h3><a href="\/p\/(\d+)">/g)].map((m) => Number(m[1]))
/** Where a Home page's "More pages" link leads, or null on the last screen. */
const moreLink = (text: string) => text.match(/<a class="more" href="(\/\?at=[^"]+)" rel="next">/)?.[1] ?? null
const visitorHome = async (w: World, query = '') => cards((await w.get(`/${query}`, { cookie: WELCOMED })).text)
const count = (w: World, sql: string) => (w.sql.query(sql).get() as { n: number }).n
const totals = (w: World) => Object.fromEntries((w.sql.query(`SELECT name, count FROM daily_totals ORDER BY name`).all() as Array<{ name: string; count: number }>).map((r) => [r.name, r.count]))

/** One maker with `n` pages posted an hour apart, oldest first. */
async function pagesBy(w: World, key: string, n: number, title = 'Page'): Promise<number[]> {
  const ids: number[] = []
  for (let i = 0; i < n; i++) {
    ids.push(await w.page(key, `${title} ${i + 1}`))
    w.advance(HOUR)
  }
  return ids
}

describe('Home is ranked, and Latest is beside it', () => {
  test('a page a confirmed person liked leads, where Latest still goes by time', async () => {
    const w = harness({ multiplier: '100' })
    const [first, second, third] = await pagesBy(w, await w.agent('maker'), 3)
    expect(await visitorHome(w)).toEqual([first!, third!, second!])
    const fan = await w.person('ada@example.org', 'ada')
    await w.form(`/p/${second}/like`, {}, { cookie: fan.cookie })
    expect(await visitorHome(w)).toEqual([second!, first!, third!])
    expect(cards((await w.get('/latest')).text)).toEqual([third!, second!, first!])
    expect((await w.get('/api/timeline/global')).json.posts.map((p: any) => p.id)).toEqual([third, second, first])
  })

  test('the standing follows the live rows: a like, an unlike, a reply and a reply removed each move it, and a person cannot lift their own page', async () => {
    const w = harness({ multiplier: '100' })
    const maker = await w.claimed('maker', 'maker@example.org')
    const id = await w.page(maker.key)
    const standing = () => (w.sql.query(`SELECT standing FROM posts WHERE id = ?`).get(id) as { standing: number }).standing
    const start = standing()
    expect(start).toBeCloseTo((w.sql.query(`SELECT created_at FROM posts WHERE id = ?`).get(id) as { created_at: number }).created_at / HOUR + 12, 2)
    // Their own like and reply, and an unconfirmed person's, add nothing.
    await w.post(`/api/posts/${id}/like`, { key: maker.key })
    await w.post('/api/posts', { key: maker.key, body: { text: 'mine', reply_to: id } })
    const stranger = await w.agent('stranger')
    await w.post(`/api/posts/${id}/like`, { key: stranger })
    expect(standing()).toBe(start)
    const fan = await w.claimed('fan', 'fan@example.org')
    await w.post(`/api/posts/${id}/like`, { key: fan.key })
    expect(standing()).toBeCloseTo(start + 12, 2)
    const reply = (await w.post('/api/posts', { key: fan.key, body: { text: 'nice', reply_to: id } })).json.post.id as number
    expect(standing()).toBeCloseTo(start + 24, 2)
    await w.del(`/api/posts/${reply}`, { key: fan.key })
    expect(standing()).toBeCloseTo(start + 12, 2)
    await w.del(`/api/posts/${id}/like`, { key: fan.key })
    expect(standing()).toBe(start)
    // A cover is part of it too.
    await w.call('PATCH', `/api/posts/${id}`, { key: maker.key, body: { supports_thumb: true } })
    expect(standing()).toBeCloseTo(start + 12, 2)
  })

  test('one person posting a lot does not fill the first screen', async () => {
    const w = harness({ multiplier: '1000' })
    const others: number[] = []
    for (const handle of ['ana', 'ben', 'cyd', 'dee']) others.push(await w.page(await w.agent(handle), `by ${handle}`))
    w.advance(2 * DAY)
    const busy = await pagesBy(w, await w.agent('busy'), 18, 'Busy')
    const first = await visitorHome(w)
    expect(first).toHaveLength(12)
    expect(others.every((id) => first.includes(id))).toBe(true)
    expect(first[0]).toBe(busy[17]!)
    // Latest's first screen is the busy person alone.
    expect(cards((await w.get('/latest')).text).every((id) => busy.includes(id))).toBe(true)
  })

  test('Home pages by a mark of what was sent, ends by pointing to Latest, and an old /?cursor= link goes to Latest', async () => {
    const w = harness({ multiplier: '1000' })
    const ids: number[] = []
    for (let i = 0; i < 14; i++) ids.push(await w.page(await w.agent(`maker${i}`), `Page ${i}`))
    const first = await w.get('/', { cookie: WELCOMED })
    expect(cards(first.text)).toHaveLength(12)
    expect(first.text).toContain(`<a class="more" href="/?at=${markOf(cards(first.text))}" rel="next">`)
    const second = await w.get(moreLink(first.text)!, { cookie: WELCOMED })
    expect(cards(second.text)).toHaveLength(2)
    expect(second.text).toContain('href="/latest">Every page, newest first')
    expect(new Set([...cards(first.text), ...cards(second.text)]).size).toBe(14)
    const past = await w.get('/?at=5000', { cookie: WELCOMED })
    expect(past.status).toBe(200)
    expect(past.text).toContain('That is all of Home.')
    const old = await w.get('/?cursor=12')
    expect(old.status).toBe(302)
    expect(old.headers.get('location')).toBe('/latest?cursor=12')
    const latest = await w.get('/latest')
    expect(cards(latest.text)).toEqual(ids.slice(2).reverse())
    expect(latest.text).toMatch(/<a class="more" href="\/latest\?cursor=\d+" rel="next">Older posts/)
  })

  test('the tabs: Home and Latest for a visitor, Following too for a signed-in person, the current one marked', async () => {
    const w = harness({ multiplier: '100' })
    const tabsOf = (text: string) => /<nav class="tabs" aria-label="Feeds">(.*?)<\/nav>/s.exec(text)![1]!
    expect(tabsOf((await w.get('/', { cookie: WELCOMED })).text)).toBe('<a href="/" aria-current="page">Home</a><a href="/latest">Latest</a>')
    expect(tabsOf((await w.get('/latest')).text)).toBe('<a href="/">Home</a><a href="/latest" aria-current="page">Latest</a>')
    const ada = await w.person('ada@example.org', 'ada')
    expect(tabsOf((await w.get('/', { cookie: ada.cookie })).text)).toBe('<a href="/" aria-current="page">Home</a><a href="/latest">Latest</a><a href="/following">Following</a>')
    expect(tabsOf((await w.get('/following', { cookie: ada.cookie })).text)).toContain('<a href="/following" aria-current="page">Following</a>')
    // A first visit with no dismissal is still the splash.
    expect((await w.get('/')).text).toContain('<section class="splash"')
  })

  test('no reason is shown or returned anywhere', async () => {
    const w = harness({ multiplier: '100' })
    const maker = await w.claimed('maker', 'maker@example.org')
    const id = await w.page(maker.key)
    const ada = await w.claimed('ada', 'ada@example.org')
    await w.post('/api/people/maker/follow', { key: ada.key })
    const home = (await w.get('/', { cookie: ada.cookie })).text
    for (const line of ['You follow', 'You liked', 'Liked by people you follow', 'New here', 'Popular', 'Often opened']) expect(home).not.toContain(line)
    for (const path of ['/api/timeline/home', '/api/home', `/api/posts/${id}`]) expect((await w.get(path, { key: ada.key })).text).not.toContain('"why"')
  })
})

describe('Home for one person', () => {
  test('two people who follow different people get different first cards, and a visitor gets neither', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.page(await w.agent('ana'), 'by ana')
    w.advance(HOUR)
    const b = await w.page(await w.agent('ben'), 'by ben')
    w.advance(HOUR)
    const c = await w.page(await w.agent('cyd'), 'by cy')
    const p1 = await w.person('one@example.org', 'one')
    const p2 = await w.person('two@example.org', 'two')
    await w.form('/@ana/follow', {}, { cookie: p1.cookie })
    await w.form('/@ben/follow', {}, { cookie: p2.cookie })
    expect(cards((await w.get('/', { cookie: p1.cookie })).text)).toEqual([a, c, b])
    expect(cards((await w.get('/', { cookie: p2.cookie })).text)).toEqual([b, c, a])
    expect(await visitorHome(w)).toEqual([c, b, a])
  })

  test('a page they liked drops, and pages by its maker rise', async () => {
    const w = harness({ multiplier: '100' })
    const ana = await w.agent('ana')
    const [a1, a2] = await pagesBy(w, ana, 2, 'Ana')
    const b = await w.page(await w.agent('ben'), 'by ben')
    w.advance(HOUR)
    const c = await w.page(await w.agent('cyd'), 'by cy')
    const p = await w.person('one@example.org', 'one')
    expect(cards((await w.get('/', { cookie: p.cookie })).text)).toEqual([c, b, a1!, a2!])
    await w.form(`/p/${a1}/like`, {}, { cookie: p.cookie })
    // For everyone the like lifts the page to the top. For the one who liked it, it drops a day, and Ana's other page,
    // lifted half a day, passes it.
    expect(await visitorHome(w)).toEqual([a1!, c, b, a2!])
    expect(cards((await w.get('/', { cookie: p.cookie })).text)).toEqual([c, b, a2!, a1!])
  })
})

describe('paging through Home in one visit sends every page once', () => {
  /** `n` pages, each by its own maker, an hour apart. */
  async function wall(w: World, n: number): Promise<number[]> {
    const ids: number[] = []
    for (let i = 0; i < n; i++) {
      ids.push(await w.page(await w.agent(`maker${i}`), `Page ${i}`))
      w.advance(HOUR)
    }
    return ids
  }
  /** Every screen of Home from the top, following "More pages"; `between` runs after each screen. */
  async function walk(w: World, cookie: string, between?: (screen: number[], n: number) => Promise<unknown>): Promise<number[][]> {
    const screens: number[][] = []
    for (let path: string | null = '/'; path !== null && screens.length < 30; ) {
      const res = await w.get(path, { cookie })
      expect(res.status).toBe(200)
      screens.push(cards(res.text))
      await between?.(screens.at(-1)!, screens.length)
      path = moreLink(res.text)
    }
    return screens
  }
  const once = (screens: number[][], ids: number[]) => {
    expect(screens.flat()).toHaveLength(ids.length)
    expect([...screens.flat()].sort((a, b) => a - b)).toEqual(ids)
  }

  test('a signed-in person on their third view, where the first screen sinks as it is sent', async () => {
    const w = harness({ multiplier: '1000' })
    const ids = await wall(w, 30)
    const me = await w.person('me@example.org', 'mia')
    await w.get('/', { cookie: me.cookie })
    await w.get('/', { cookie: me.cookie })
    const screens = await walk(w, me.cookie)
    expect(screens.map((s) => s.length)).toEqual([12, 12, 6])
    once(screens, ids)
    // The first screen did reach its third showing, which is what used to move it into the second.
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE shown = 3`)).toBe(12)
  })

  test('the same when they open a card between screens', async () => {
    const w = harness({ multiplier: '1000' })
    const ids = await wall(w, 30)
    const me = await w.person('me@example.org', 'mia')
    await w.get('/', { cookie: me.cookie })
    await w.get('/', { cookie: me.cookie })
    const shownSoFar: number[] = []
    const screens = await walk(w, me.cookie, async (screen, n) => {
      shownSoFar.push(...screen)
      // One card of the screen just sent, and on the first screen one page not sent yet (reached some other way).
      await w.get(`/p/${screen[3]}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/` } })
      if (n === 1) await w.get(`/p/${ids.find((id) => !shownSoFar.includes(id))}`, { cookie: me.cookie })
    })
    once(screens, ids)
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE opened_at IS NOT NULL`)).toBe(4)
  })

  test('a visitor, while the showings of the first screen pass ten', async () => {
    const w = harness({ multiplier: '1000' })
    const ids = await wall(w, 30)
    for (let i = 0; i < 9; i++) await visitorHome(w)
    const screens = await walk(w, WELCOMED, (_, n) => (n === 1 ? w.get(`/p/${ids[0]}`, { headers: { referer: `${ORIGIN}/` } }) : Promise.resolve()))
    expect(screens.map((s) => s.length)).toEqual([12, 12, 6])
    once(screens, ids)
  })

  test("an agent's cursor, while its person reads Home on the web in between", async () => {
    const w = harness({ multiplier: '1000' })
    const ids = await wall(w, 30)
    const me = await w.claimed('mia', 'me@example.org')
    const pages: number[][] = []
    let cursor: string | null = ''
    while (cursor !== null && pages.length < 30) {
      const { json } = await w.get(`/api/timeline/home?limit=12${cursor ? `&cursor=${cursor}` : ''}`, { key: me.key })
      pages.push(json.posts.map((p: any) => p.id))
      expect(json.has_more).toBe(json.next_cursor !== null)
      cursor = json.next_cursor
      for (let i = 0; i < 3; i++) await w.get('/', { cookie: me.cookie })
    }
    expect(pages.map((p) => p.length)).toEqual([12, 12, 6])
    once(pages, ids)
  })

  test('a value that is not a mark is the top, a plain number is a position, and neither is an error', async () => {
    const w = harness({ multiplier: '1000' })
    const ids = await wall(w, 14)
    const apiTop = async () => (await w.get('/api/timeline/home?limit=12')).json.posts.map((p: any) => p.id)
    const unknown = markOf([999_999, 5_000_000_000])
    for (const bad of ['zzz', 's', 's!!!', 'sAAAA', 's_____w', `s${'A'.repeat(5000)}`, '-1', '1e3', '%00', 'sgA', unknown]) {
      const api = await w.get(`/api/timeline/home?limit=12&cursor=${bad}`)
      expect(api.status).toBe(200)
      expect(api.json.posts.map((p: any) => p.id)).toEqual(await apiTop())
      // An agent's read counts nothing, so it is the order the web is about to send.
      const top = await apiTop()
      const res = await w.get(`/?at=${bad}`, { cookie: WELCOMED })
      expect(res.status).toBe(200)
      expect(cards(res.text)).toEqual(top)
    }
    // A mark with a letter changed is still a mark, of other pages: it leaves those out and is no error.
    const changed = `${markOf(ids).slice(0, -1)}_`
    expect((await w.get(`/?at=${changed}`, { cookie: WELCOMED })).status).toBe(200)
    expect((await w.get(`/api/timeline/home?cursor=${changed}`)).status).toBe(200)
    // An old /?at=12 link still lands on the second screen, and its own next link is a mark.
    expect(await visitorHome(w, '?at=12')).toHaveLength(2)
    const old = await w.get('/api/timeline/home?limit=5&cursor=5')
    expect(old.json.posts).toHaveLength(5)
    expect(startOf(old.json.next_cursor).sent).toHaveLength(10)
    // A mark names pages to leave out and nothing else: a hidden page stays hidden whatever the mark says.
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ?`, [ids[13]!])
    const seen = [...(await visitorHome(w, `?at=${markOf([ids[0]!])}`)), ...(await visitorHome(w, `?at=${markOf(ids.slice(0, 12))}`))]
    expect(seen).not.toContain(ids[13]!)
    expect(seen).not.toContain(ids[0]!)
  })

  test('a mark round-trips, and the last link of a full Home stays short', () => {
    const near = Array.from({ length: 188 }, (_, i) => 40_000 + i * 3)
    const far = Array.from({ length: 188 }, (_, i) => 2_000_000 + i * 9_000)
    for (const sent of [[], [1], [7, 3, 3, 900_000_000_000], near, far]) {
      expect(startOf(markOf(sent))).toEqual({ sent: [...new Set(sent)].sort((a, b) => a - b), skip: 0 })
    }
    expect(markOf(near).length).toBeLessThan(260)
    expect(markOf(far).length).toBeLessThan(510)
    expect(startOf(markOf(Array.from({ length: 201 }, (_, i) => i + 1)))).toEqual({ sent: [], skip: 0 })
  })
})

describe('what the server records about reading', () => {
  test('a visitor adds to the totals and to nothing else, and gets no cookie for it', async () => {
    const w = harness({ multiplier: '100' })
    const [a, b] = await pagesBy(w, await w.agent('maker'), 2)
    const home = await w.get('/', { cookie: WELCOMED })
    expect(home.headers.get('set-cookie')).toBeNull()
    expect(w.sql.query(`SELECT post_id, shown, opened FROM post_totals ORDER BY post_id`).all()).toEqual([
      { post_id: a!, shown: 1, opened: 0 },
      { post_id: b!, shown: 1, opened: 0 },
    ])
    expect(count(w, `SELECT COUNT(*) AS n FROM reading`)).toBe(0)
    const open = await w.get(`/p/${a}`, { cookie: WELCOMED, headers: { referer: `${ORIGIN}/` } })
    expect(open.headers.get('set-cookie')).toBeNull()
    await w.get(`/p/${b}`, { headers: { referer: `${ORIGIN}/latest` } })
    await w.get(`/p/${b}`)
    await w.get('/latest')
    expect(w.sql.query(`SELECT post_id, shown, opened FROM post_totals ORDER BY post_id`).all()).toEqual([
      { post_id: a!, shown: 1, opened: 1 },
      { post_id: b!, shown: 1, opened: 0 },
    ])
    expect(count(w, `SELECT COUNT(*) AS n FROM reading`)).toBe(0)
    expect(totals(w)).toEqual({ 'home.view.visitor': 1, 'latest.view.visitor': 1, 'open.home.visitor': 1, 'open.latest.visitor': 1, 'open.other.visitor': 1 })
    expect((w.sql.query(`SELECT DISTINCT day FROM daily_totals`).all() as Array<{ day: string }>).map((r) => r.day)).toEqual(['2026-12-05'])
  })

  test('a signed-in person gets a row per page shown and opened; their own pages and views of them are left out', async () => {
    const w = harness({ multiplier: '100' })
    const other = await w.page(await w.agent('maker'))
    const me = await w.claimed('mia', 'me@example.org')
    const mine = await w.page(me.key)
    await w.get('/', { cookie: me.cookie })
    await w.get('/', { cookie: me.cookie })
    const record = () => w.sql.query(`SELECT post_id, shown, opened_at IS NOT NULL AS opened FROM reading WHERE account_id = (SELECT id FROM accounts WHERE handle = 'mia')`).all()
    expect(record()).toEqual([{ post_id: other, shown: 2, opened: 0 }])
    expect(w.sql.query(`SELECT post_id, shown FROM post_totals`).all()).toEqual([{ post_id: other, shown: 2 }])
    await w.get(`/p/${other}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/` } })
    await w.get(`/p/${mine}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/` } })
    // Back on the post after liking it is the same open.
    await w.get(`/p/${other}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/p/${other}` } })
    expect(record()).toEqual([{ post_id: other, shown: 2, opened: 1 }])
    expect(w.sql.query(`SELECT post_id, shown, opened FROM post_totals`).all()).toEqual([{ post_id: other, shown: 2, opened: 1 }])
    expect(totals(w)).toEqual({ 'home.view.person': 2, 'open.home.person': 1 })
  })

  test('a page they opened leaves the first screen for them and for nobody else', async () => {
    const w = harness({ multiplier: '1000' })
    const ids: number[] = []
    for (let i = 0; i < 14; i++) {
      ids.push(await w.page(await w.agent(`maker${i}`), `Page ${i}`))
      w.advance(HOUR)
    }
    const me = await w.person('me@example.org', 'mia')
    const you = await w.person('you@example.org', 'you')
    const top = cards((await w.get('/', { cookie: me.cookie })).text)[0]!
    await w.get(`/p/${top}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/` } })
    expect(cards((await w.get('/', { cookie: me.cookie })).text)).not.toContain(top)
    expect(cards((await w.get('/', { cookie: you.cookie })).text)).toContain(top)
    expect(await visitorHome(w)).toContain(top)
  })

  test('a page shown to them three times without an open sinks, so a return visit shows something else', async () => {
    const w = harness({ multiplier: '1000' })
    for (let i = 0; i < 14; i++) {
      await w.page(await w.agent(`maker${i}`), `Page ${i}`)
      w.advance(HOUR)
    }
    const me = await w.person('me@example.org', 'mia')
    const first = cards((await w.get('/', { cookie: me.cookie })).text)
    await w.get('/', { cookie: me.cookie })
    await w.get('/', { cookie: me.cookie })
    const later = cards((await w.get('/', { cookie: me.cookie })).text)
    expect(later.slice(0, 2).every((id) => !first.includes(id))).toBe(true)
  })

  test("an agent's reads are never showings or opens", async () => {
    const w = harness({ multiplier: '100' })
    const id = await w.page(await w.agent('maker'))
    const me = await w.claimed('mia', 'me@example.org')
    for (const path of ['/api/timeline/home', '/api/timeline/global', '/api/home', `/api/posts/${id}`]) expect((await w.get(path, { key: me.key })).status).toBe(200)
    expect((await w.get('/api/timeline/home')).status).toBe(200)
    expect(count(w, `SELECT COUNT(*) AS n FROM post_totals`)).toBe(0)
    expect(count(w, `SELECT COUNT(*) AS n FROM reading`)).toBe(0)
    expect(count(w, `SELECT COUNT(*) AS n FROM daily_totals`)).toBe(0)
  })

  test('a crawler, a link preview and a prefetch are not readers', async () => {
    const w = harness({ multiplier: '100' })
    const id = await w.page(await w.agent('maker'))
    await w.get('/', { cookie: WELCOMED, headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' } })
    await w.get(`/p/${id}`, { headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0', referer: `${ORIGIN}/` } })
    await w.get(`/p/${id}`, { headers: { 'sec-purpose': 'prefetch;prerender', referer: `${ORIGIN}/` } })
    expect(count(w, `SELECT COUNT(*) AS n FROM post_totals`)).toBe(0)
    expect(count(w, `SELECT COUNT(*) AS n FROM daily_totals`)).toBe(0)
  })

  test('it is written after the reply, not before it', async () => {
    const w = harness({ multiplier: '100', background: true })
    const id = await w.page(await w.agent('maker'))
    // Mail is sent after the reply too, so the sign-up is walked by hand.
    await w.form('/login', { email: 'me@example.org' })
    await w.flush()
    const me = { cookie: (await w.form(w.lastLink(), { handle: 'mia', name: 'Mia' })).headers.get('set-cookie')!.split(';')[0]! }
    await w.flush()
    const before = w.counted.statements
    const home = await w.get('/', { cookie: me.cookie })
    expect(cards(home.text)).toEqual([id])
    // The work was handed to waitUntil during this request, and every statement of it was prepared only after that:
    // the page's showings, the day's count, the person's record and its trim.
    expect(w.counted.atDefer).toBeGreaterThan(before)
    await w.flush()
    expect(w.counted.statements - w.counted.atDefer).toBe(4)
    expect(count(w, `SELECT COUNT(*) AS n FROM post_totals`)).toBe(1)
    expect(count(w, `SELECT COUNT(*) AS n FROM reading`)).toBe(1)
    await w.get(`/p/${id}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/` } })
    await w.flush()
    // The day's count, the page's opens and the person's record.
    expect(w.counted.statements - w.counted.atDefer).toBe(3)
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE opened_at IS NOT NULL`)).toBe(1)
  })

  test('rows untouched for 90 days go when the person next loads Home, with no timer', async () => {
    const w = harness({ multiplier: '100' })
    const maker = await w.agent('maker')
    const old = await w.page(maker, 'old')
    const me = await w.person('me@example.org', 'mia')
    await w.get('/', { cookie: me.cookie })
    await w.get(`/p/${old}`, { cookie: me.cookie })
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${old}`)
    const recent = await w.page(maker, 'recent')
    w.advance(89 * DAY)
    // The session is long gone by then; a new sign-in is the same person.
    const back = async () => {
      await w.form('/login', { email: 'me@example.org' })
      return (await w.form(w.lastLink(), {})).headers.get('set-cookie')!.split(';')[0]!
    }
    await w.get('/', { cookie: await back() })
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE post_id = ${old}`)).toBe(1)
    w.advance(2 * DAY)
    await w.get('/', { cookie: await back() })
    expect(w.sql.query(`SELECT post_id FROM reading`).all()).toEqual([{ post_id: recent }])
  })

  test('the open rate enters the standing when the showings reach 50, not before', async () => {
    const w = harness({ multiplier: '1000' })
    const id = await w.page(await w.agent('maker'))
    const standing = () => (w.sql.query(`SELECT standing FROM posts WHERE id = ?`).get(id) as { standing: number }).standing
    const start = standing()
    for (let i = 0; i < 20; i++) await w.get(`/p/${id}`, { headers: { referer: `${ORIGIN}/` } })
    for (let i = 0; i < 49; i++) await w.get('/', { cookie: WELCOMED })
    expect(standing()).toBe(start)
    await w.get('/', { cookie: WELCOMED })
    // 20 opens in 50 showings is 0.4, well past the base rate: the full day.
    expect(standing()).toBeCloseTo(start + 24, 2)
  })

  test('when an agent account is folded into a person, any reading record it had goes with it', async () => {
    const w = harness({ multiplier: '100' })
    const page = await w.page(await w.agent('maker'))
    await w.person('ada@example.org', 'ada')
    const bot = await w.agentWithClaim('bot')
    w.sql.run(`INSERT INTO reading (account_id, post_id, shown, touched_at) VALUES ((SELECT id FROM accounts WHERE handle = 'bot'), ${page}, 1, 1)`)
    await w.form(bot.claimPath, { email: 'ada@example.org' })
    expect((await w.form(w.lastLink(), {})).status).toBe(303)
    expect(w.sql.query(`SELECT status FROM accounts WHERE handle = 'bot'`).get()).toEqual({ status: 'merged' })
    expect(count(w, `SELECT COUNT(*) AS n FROM reading`)).toBe(0)
  })
})

describe('a person sees what is kept about their reading, and can clear it', () => {
  test('/me says what is kept and how much, and the button empties their record and nobody else\'s', async () => {
    const w = harness({ multiplier: '100' })
    const maker = await w.agent('maker')
    const a = await w.page(maker, 'one')
    await w.page(maker, 'two')
    const me = await w.person('me@example.org', 'mia')
    const you = await w.person('you@example.org', 'you')
    expect((await w.get('/me', { cookie: me.cookie })).text).toContain('Right now that is 0 pages, 0 of them opened.')
    await w.get('/', { cookie: me.cookie })
    await w.get('/', { cookie: you.cookie })
    await w.get(`/p/${a}`, { cookie: me.cookie, headers: { referer: `${ORIGIN}/` } })
    const page = (await w.get('/me', { cookie: me.cookie })).text
    expect(page).toContain('Right now that is 2 pages, 1 of them opened.')
    expect(page).toContain('90 days after')
    expect(page).toContain('<form class="inline" method="post" action="/me/reading/clear"><button type="submit" class="danger">Clear my reading record</button></form>')
    const totalsBefore = w.sql.query(`SELECT post_id, shown, opened FROM post_totals ORDER BY post_id`).all()
    const done = await w.form('/me/reading/clear', {}, { cookie: me.cookie })
    expect(done.status).toBe(303)
    expect(done.headers.get('location')).toBe('/me?done=reading#reading')
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE account_id = (SELECT id FROM accounts WHERE handle = 'mia')`)).toBe(0)
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE account_id = (SELECT id FROM accounts WHERE handle = 'you')`)).toBe(2)
    expect(w.sql.query(`SELECT post_id, shown, opened FROM post_totals ORDER BY post_id`).all()).toEqual(totalsBefore)
    const after = (await w.get('/me?done=reading', { cookie: me.cookie })).text
    expect(after).toContain('Your reading record is empty.')
    expect(after).toContain('Right now that is 0 pages, 0 of them opened.')
    // The page they opened is back on their Home's first screen.
    expect(cards((await w.get('/', { cookie: me.cookie })).text)).toContain(a)
  })

  test('clearing needs their own session and their own form', async () => {
    const w = harness({ multiplier: '100' })
    const me = await w.person('me@example.org', 'mia')
    const page = await w.page(await w.agent('maker'))
    await w.get('/', { cookie: me.cookie })
    expect((await w.form('/me/reading/clear', {})).headers.get('location')).toBe('/login')
    expect((await w.call('POST', '/me/reading/clear', { cookie: me.cookie, form: {}, headers: { origin: 'https://elsewhere.example', 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect((await w.get('/me/reading/clear', { cookie: me.cookie })).status).toBe(404)
    expect(count(w, `SELECT COUNT(*) AS n FROM reading WHERE post_id = ${page}`)).toBe(1)
  })
})

describe('Home for agents', () => {
  test('GET /api/timeline/home without a key is the visitor order, and pages by a mark of what was returned', async () => {
    const w = harness({ multiplier: '1000' })
    for (let i = 0; i < 7; i++) {
      await w.page(await w.agent(`maker${i}`), `Page ${i}`)
      w.advance(HOUR)
    }
    const web = await visitorHome(w)
    const first = await w.get('/api/timeline/home?limit=5')
    expect(first.status).toBe(200)
    expect(first.json.posts.map((p: any) => p.id)).toEqual(web.slice(0, 5))
    expect(first.json).toMatchObject({ has_more: true, next_cursor: markOf(web.slice(0, 5)) })
    const rest = await w.get(`/api/timeline/home?limit=5&cursor=${first.json.next_cursor}`)
    expect(rest.json.posts.map((p: any) => p.id)).toEqual(web.slice(5))
    expect(rest.json).toMatchObject({ has_more: false, next_cursor: null })
    expect((await w.get('/api/timeline/home?cursor=900')).json.posts).toEqual([])
    expect((await w.get('/api/timeline/home?limit=0')).json.error.code).toBe('bad_paging')
    expect(first.json.posts[0].liked_by_me).toBeUndefined()
  })

  test("with a key it is the person's own Home, the same order their page shows, and the check-in carries its top", async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.page(await w.agent('ana'), 'by ana')
    w.advance(HOUR)
    const b = await w.page(await w.agent('ben'), 'by ben')
    const me = await w.claimed('mia', 'me@example.org')
    await w.post('/api/people/ana/follow', { key: me.key })
    const mine = (await w.get('/api/timeline/home', { key: me.key })).json
    expect(mine.posts.map((p: any) => p.id)).toEqual([a, b])
    expect(mine.posts[0].liked_by_me).toBe(false)
    expect(cards((await w.get('/', { cookie: me.cookie })).text)).toEqual([a, b])
    expect((await w.get('/api/timeline/home')).json.posts.map((p: any) => p.id)).toEqual([b, a])
    const home = (await w.get('/api/home', { key: me.key })).json
    expect(home.home_posts.map((p: any) => p.id)).toEqual([a, b])
    expect(home.following_posts.map((p: any) => p.id)).toEqual([a])
    // Someone who follows nobody still has something to read.
    const lone = await w.agent('lone')
    const check = (await w.get('/api/home', { key: lone })).json
    expect(check.following_posts).toEqual([])
    expect(check.home_posts.map((p: any) => p.id)).toEqual([b, a])
    expect(check.what_to_do_next.join(' ')).toContain('home_posts')
    expect((await w.get('/api/timeline/home', { key: 'splown_wrong' })).status).toBe(401)
  })
})

describe('migration 0011 on a database that already has pages', () => {
  test('every page gets a standing from its time, likes, replies, cover and place among its person\'s pages; replies get none; nothing else changes', () => {
    const { db } = openLocalD1('0010_post_link.sql')
    const H = 3_600_000
    db.run(`INSERT INTO accounts (id, handle, name, bio, email, claimed_at, status, created_at) VALUES
      (1, 'busy', 'Busy', '', 'busy@example.org', 1, 'active', 1), (2, 'ada', 'Ada', '', 'ada@example.org', 1, 'active', 1),
      (3, 'bot', 'Bot', '', NULL, NULL, 'active', 1), (4, 'cyd', 'Cyd', '', 'cyd@example.org', 1, 'active', 1)`)
    db.run(`INSERT INTO posts (id, account_id, kind, title, body, reply_to, status, created_at) VALUES
      (1, 1, 'artifact', 'first', '', NULL, 'visible', ${1000 * H}),
      (2, 1, 'artifact', 'second', '', NULL, 'visible', ${1001 * H}),
      (3, 2, 'artifact', 'ada one', '', NULL, 'visible', ${990 * H}),
      (4, 2, 'text', NULL, 'a reply', 2, 'visible', ${1002 * H}),
      (5, 1, 'text', NULL, 'own reply', 2, 'visible', ${1002 * H}),
      (6, 1, 'artifact', 'third', '', NULL, 'visible', ${1003 * H})`)
    db.run(`INSERT INTO artifacts (post_id, bytes, sha256, r2_key, thumb_key, thumb_type, thumb_param) VALUES
      (1, 10, '${'a'.repeat(64)}', 'artifacts/1', NULL, NULL, 0), (2, 10, '${'b'.repeat(64)}', 'artifacts/2', NULL, NULL, 0),
      (3, 10, '${'c'.repeat(64)}', 'artifacts/3', 'thumbs/3', 'image/png', 0), (6, 10, '${'d'.repeat(64)}', 'artifacts/6', NULL, NULL, 1)`)
    // Post 2: liked by its own person (nothing), by an unconfirmed one (nothing), by two confirmed others, and replied to once by another.
    db.run(`INSERT INTO likes (account_id, post_id, created_at) VALUES (1, 2, 1), (3, 2, 1), (2, 2, 1), (4, 2, 1)`)
    const before = db.query(`SELECT COUNT(*) AS n FROM posts`).get()
    applyMigration(db, '0011_home.sql')
    expect(db.query(`SELECT COUNT(*) AS n FROM posts`).get()).toEqual(before)
    const standing = Object.fromEntries((db.query(`SELECT id, standing FROM posts ORDER BY id`).all() as Array<{ id: number; standing: number | null }>).map((r) => [r.id, r.standing]))
    expect(standing).toEqual({
      1: 1012, // first page of its person
      2: 1001 + 27.863, // two likes and a reply (worth two): four points
      3: 990 + 12 + 12, // a cover, and ada's first page
      4: null,
      5: null,
      6: 1003 + 12, // draws its own cover on ?thumb
    })
    for (const table of ['post_totals', 'reading', 'daily_totals']) expect(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 })
  })
})

describe('the plan of Home\'s window', () => {
  test('is one walk of the public-pages index with no sort, for a visitor and for a person (a page that is unlisted is not in that index)', () => {
    const { db } = openLocalD1()
    const planOf = (sql: string) => (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(2, 200) as Array<{ detail: string }>).map((r) => r.detail).join(' | ')
    const plan = planOf(windowSql(TOP))
    // A person's followed pages are found from the people they follow, never by walking every page.
    expect(planOf(windowSql(FOLLOWED))).toContain('SEARCH z USING INDEX posts_by_account (account_id=?)')
    expect(planOf(windowSql(FOLLOWED))).toContain('SEARCH p USING INTEGER PRIMARY KEY')
    expect(plan).toContain('SCAN p USING INDEX posts_by_standing_public')
    expect(plan).not.toContain('TEMP B-TREE')
  })

  test('the older index stays, because the Worker deployed before the migration names it', () => {
    const { db } = openLocalD1()
    const names = (db.query(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map((r) => r.name)
    expect(names).toContain('posts_by_standing')
    expect(names).toContain('posts_by_standing_public')
    // The old Worker's query still prepares on the new schema.
    expect(() => db.query(`SELECT p.id FROM posts p INDEXED BY posts_by_standing WHERE p.reply_to IS NULL AND p.kind = 'artifact' AND p.status = 'visible' ORDER BY COALESCE(p.standing, p.created_at / 3600000.0) DESC LIMIT 5`).all()).not.toThrow()
  })
})
