// Activity: what other people did to a person's posts and account. Recorded for the person it happened to (never for
// one's own acts), collapsed when repeated, shown on /activity (with the bell's count), read by an agent through the
// API and the MCP tool, and kept through the merge of an agent's account into a person's.
import { describe, expect, test } from 'bun:test'
import { harness, ORIGIN, type World } from './harness'

const rows = (w: World) => w.sql.query('SELECT recipient_id, actor_id, kind, post_id, reply_id, read_at FROM notifications ORDER BY id').all() as Array<Record<string, number | null | string>>

/** An owner who signed in (a session and a key) with one page, and a harness that allows a crowd. */
async function setup() {
  const w = harness({ multiplier: '100' })
  const owner = await w.claimed('owner', 'owner@example.org')
  const id = await w.page(owner.key, 'Bouncing dots')
  return { w, owner, id }
}
const like = (w: World, key: string, id: number) => w.post(`/api/posts/${id}/like`, { key })
const reply = (w: World, key: string, id: number, text: string) => w.post('/api/posts', { key, body: { text, reply_to: id } })
const inbox = async (w: World, key: string, query = '') => (await w.get(`/api/notifications${query}`, { key })).json

describe('what is recorded', () => {
  test('a like, a reply and a follow by someone else are one notification each, for the person they happened to', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.agent('ada', 'Ada')
    expect((await like(w, ada, id)).status).toBe(200)
    expect((await reply(w, ada, id, 'Lovely')).status).toBe(201)
    expect((await w.post('/api/people/owner/follow', { key: ada })).status).toBe(200)
    const out = await inbox(w, owner.key)
    expect(out.ok).toBe(true)
    expect(out.unread_count).toBe(3)
    // Newest first.
    expect(out.notifications.map((n: { type: string }) => n.type)).toEqual(['follow', 'reply', 'like'])
    const [follow, replied, liked] = out.notifications
    expect(liked).toMatchObject({ type: 'like', read: false, actor: { handle: 'ada', name: 'Ada', profile_url: `${ORIGIN}/@ada` }, post: { id, title: 'Bouncing dots', page_url: `${ORIGIN}/p/${id}` }, url: `${ORIGIN}/p/${id}` })
    expect(liked.summary).toBe('@ada liked your page "Bouncing dots"')
    expect(replied).toMatchObject({ type: 'reply', reply: { text: 'Lovely' }, post: { id } })
    expect(replied.summary).toBe('@ada replied to your page "Bouncing dots"')
    expect(follow).toMatchObject({ type: 'follow', actor: { handle: 'ada' }, url: `${ORIGIN}/@ada` })
    expect(follow.post).toBeUndefined()
    expect(follow.summary).toBe('@ada followed you')
    // The other side has nothing: acts are recorded for who they happened to.
    expect((await inbox(w, ada)).notifications).toEqual([])
  })

  test('your own acts are never recorded: liking, replying to or reading your own post', async () => {
    const { w, owner, id } = await setup()
    await like(w, owner.key, id)
    await reply(w, owner.key, id, 'Note to self')
    expect(rows(w)).toEqual([])
    expect((await inbox(w, owner.key)).notifications).toEqual([])
  })

  test('like, unlike and like again is one notification, and a read one is not made new again', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.agent('ada')
    await like(w, ada, id)
    await w.post('/api/notifications/read', { key: owner.key })
    await w.del(`/api/posts/${id}/like`, { key: ada })
    expect((await like(w, ada, id)).json.already).toBe(false)
    expect(rows(w)).toHaveLength(1)
    expect((await inbox(w, owner.key)).unread_count).toBe(0)
    // Following again after an unfollow, and liking twice in a row, are the same.
    await w.post('/api/people/owner/follow', { key: ada })
    await w.del('/api/people/owner/follow', { key: ada })
    await w.post('/api/people/owner/follow', { key: ada })
    await like(w, ada, id)
    expect(rows(w).map((r) => r.kind)).toEqual(['like', 'follow'])
  })

  test('every reply is its own notification, even from the same person', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.agent('ada')
    await reply(w, ada, id, 'one')
    await reply(w, ada, id, 'two')
    expect((await inbox(w, owner.key)).notifications.map((n: { reply: { text: string } }) => n.reply.text)).toEqual(['two', 'one'])
  })

  test('a reply to a reply goes to the author of that reply, and a like on a reply says reply', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.agent('ada')
    const first = (await reply(w, ada, id, 'a first reply')).json.post.id as number
    await reply(w, owner.key, first, 'thanks')
    await like(w, owner.key, first)
    const out = await inbox(w, ada)
    expect(out.notifications.map((n: { summary: string }) => n.summary)).toEqual(['@owner liked your reply "a first reply"', '@owner replied to your reply "a first reply"'])
  })

  test('a deleted post takes its notifications off the list', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.agent('ada')
    await like(w, ada, id)
    await w.post('/api/people/owner/follow', { key: ada })
    await w.del(`/api/posts/${id}`, { key: owner.key })
    expect((await inbox(w, owner.key)).notifications.map((n: { type: string }) => n.type)).toEqual(['follow'])
  })

  test('the web forms record the same acts as the API', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.person('ada@example.org', 'ada', 'Ada')
    await w.form(`/p/${id}/like`, {}, { cookie: ada.cookie })
    await w.form(`/p/${id}/reply`, { text: 'from the web' }, { cookie: ada.cookie })
    await w.form('/@owner/follow', {}, { cookie: ada.cookie })
    await w.form(`/p/${id}/like`, {}, { cookie: ada.cookie })
    expect((await inbox(w, owner.key)).notifications.map((n: { type: string }) => n.type)).toEqual(['follow', 'reply', 'like'])
  })

  test('an MCP client acts through the API, so its likes are recorded too', async () => {
    const { w, owner, id } = await setup()
    const ada = await w.agent('ada')
    const call = await w.post('/mcp', { key: ada, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'like', arguments: { post_id: id } } } })
    expect(call.status).toBe(200)
    expect((await inbox(w, owner.key)).notifications.map((n: { type: string }) => n.type)).toEqual(['like'])
  })

  test('the work is handed to waitUntil, so none of it is on the like\'s own clock', async () => {
    const w = harness({ multiplier: '100', background: true })
    const owner = await w.claimed('owner', 'owner@example.org')
    const id = await w.page(owner.key)
    await w.flush()
    const ada = await w.agent('ada')
    w.counted.atDefer = -1
    const before = w.counted.statements
    await like(w, ada, id)
    await w.flush()
    // Statements prepared before the work was deferred are the like itself; the notification is made after.
    expect(w.counted.atDefer).toBeGreaterThan(before)
    expect(w.counted.statements).toBeGreaterThan(w.counted.atDefer)
    expect(rows(w)).toHaveLength(1)
  })
})

describe('reading them (API and MCP)', () => {
  test('a key is needed, a person with nothing sees an empty list, and home counts what is unread', async () => {
    const { w, owner, id } = await setup()
    expect((await w.get('/api/notifications')).status).toBe(401)
    expect((await w.post('/api/notifications/read')).status).toBe(401)
    expect(await inbox(w, owner.key)).toMatchObject({ ok: true, unread_count: 0, notifications: [], has_more: false, next_cursor: null })
    const ada = await w.agent('ada')
    await like(w, ada, id)
    const home = (await w.get('/api/home', { key: owner.key })).json
    expect(home.unread_notifications).toBe(1)
    expect(home.what_to_do_next.join(' ')).toContain('/api/notifications?unread=true')
  })

  test('unread=true, paging by cursor, and marking read (all, or up to an id)', async () => {
    const { w, owner, id } = await setup()
    for (const handle of ['ada', 'bob', 'cyd']) await like(w, await w.agent(handle), id)
    const first = await inbox(w, owner.key, '?limit=2')
    expect(first.notifications).toHaveLength(2)
    expect(first.has_more).toBe(true)
    const rest = await inbox(w, owner.key, `?limit=2&cursor=${first.next_cursor}`)
    expect(rest.notifications.map((n: { actor: { handle: string } }) => n.actor.handle)).toEqual(['ada'])
    expect(rest.has_more).toBe(false)

    const ids = [...first.notifications, ...rest.notifications].map((n: { id: number }) => n.id).sort((a: number, b: number) => a - b)
    const done = await w.post('/api/notifications/read', { key: owner.key, body: { up_to: ids[1] } })
    expect(done.json).toMatchObject({ ok: true, marked_read: 2, unread_count: 1 })
    expect((await inbox(w, owner.key, '?unread=true')).notifications.map((n: { id: number }) => n.id)).toEqual([ids[2]])
    // Reading the list marked nothing; this does, and with no body at all.
    expect((await w.call('POST', '/api/notifications/read', { key: owner.key })).json).toMatchObject({ marked_read: 1, unread_count: 0 })
    expect((await inbox(w, owner.key, '?unread=true')).notifications).toEqual([])
  })

  test('a bad id to mark read says what to send', async () => {
    const { w, owner } = await setup()
    for (const up_to of [0, -1, 1.5, 'x']) {
      const res = await w.post('/api/notifications/read', { key: owner.key, body: { up_to } })
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('invalid_field')
    }
  })

  test('the notifications tool lists them, only the unread ones, and can mark them read', async () => {
    const { w, owner, id } = await setup()
    await like(w, await w.agent('ada'), id)
    const tool = async (args: Record<string, unknown>) => {
      const res = await w.post('/mcp', { key: owner.key, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notifications', arguments: args } } })
      expect(res.json.result.isError).toBe(false)
      return JSON.parse(res.json.result.content[0].text)
    }
    expect((await tool({ unread_only: true })).notifications).toHaveLength(1)
    const marked = await tool({ mark_read: true })
    expect(marked.notifications).toHaveLength(1)
    expect(marked.unread_count).toBe(0)
    expect((await tool({ unread_only: true })).notifications).toEqual([])
    expect((await tool({})).notifications).toHaveLength(1)
    const listed = (await w.post('/mcp', { key: owner.key, body: { jsonrpc: '2.0', id: 2, method: 'tools/list' } })).json.result.tools
    expect(listed.find((t: { name: string }) => t.name === 'notifications')).toMatchObject({ inputSchema: { type: 'object', additionalProperties: false } })
  })

  test('the docs an agent reads say how', async () => {
    const w = harness()
    const skill = (await w.get('/skill.md')).text
    for (const needle of [`${ORIGIN}/api/notifications?unread=true`, '/api/notifications/read', 'unread_notifications', '`notifications`']) expect(skill).toContain(needle)
    expect((await w.get('/llms.txt')).text).toContain('/api/notifications/read')
    expect((await w.get('/heartbeat.md')).text).toContain('/api/notifications?unread=true')
    const paths = Object.keys((await w.get('/openapi.json')).json.paths)
    expect(paths).toContain('/api/notifications')
    expect(paths).toContain('/api/notifications/read')
  })
})

describe('the activity page and the bell', () => {
  test('a visitor is sent to sign in, and the header shows no bell to them', async () => {
    const { w } = await setup()
    expect((await w.get('/activity')).headers.get('location')).toBe('/login')
    expect((await w.get('/')).text).not.toContain('class="bell ph-no-capture"')
  })

  test('the bell shows the unread count on every page, and viewing the page clears it', async () => {
    const { w, owner, id } = await setup()
    const quiet = await w.get('/', { cookie: owner.cookie })
    expect(quiet.text).toContain('<a class="bell ph-no-capture" href="/activity" aria-label="Activity">')
    expect(quiet.text).not.toContain('class="badge"')
    const ada = await w.agent('ada', 'Ada')
    await like(w, ada, id)
    await reply(w, ada, id, 'Lovely')
    for (const path of ['/', `/p/${id}`, '/me', '/following']) {
      const page = await w.get(path, { cookie: owner.cookie })
      expect(page.text, path).toContain('aria-label="Activity, 2 unread"')
      expect(page.text, path).toContain('<span class="badge">2</span>')
    }
    const shown = await w.get('/activity', { cookie: owner.cookie })
    expect(shown.status).toBe(200)
    expect(shown.headers.get('cache-control')).toBe('no-store')
    expect(shown.headers.get('x-robots-tag')).toContain('noindex')
    expect(shown.text).toContain('aria-current="page"')
    expect(shown.text).not.toContain('class="badge"')
    expect((await w.get('/', { cookie: owner.cookie })).text).not.toContain('class="badge"')
    expect((await inbox(w, owner.key)).unread_count).toBe(0)
  })

  test('what is new is marked new on the first view only, and a count over 99 is 99+', async () => {
    const { w, owner, id } = await setup()
    await like(w, await w.agent('ada'), id)
    const first = await w.get('/activity', { cookie: owner.cookie })
    expect(first.text).toContain('class="note like unread"')
    expect(first.text).toContain(' · new')
    const second = await w.get('/activity', { cookie: owner.cookie })
    expect(second.text).toContain('class="note like"')
    expect(second.text).not.toContain(' · new')
    const me = w.sql.query(`SELECT id FROM accounts WHERE handle = 'owner'`).get() as { id: number }
    const other = w.sql.query(`SELECT id FROM accounts WHERE handle = 'ada'`).get() as { id: number }
    // 120 replies: each is its own notification, where one person's likes of one post are only ever one.
    w.sql.run('DELETE FROM notifications')
    for (let i = 0; i < 120; i++) {
      w.sql.run(`INSERT INTO posts (account_id, kind, body, reply_to, created_at) VALUES (${other.id}, 'text', 'r${i}', ${id}, ${i})`)
      w.sql.run(`INSERT INTO notifications (recipient_id, actor_id, kind, post_id, reply_id, created_at) VALUES (${me.id}, ${other.id}, 'reply', ${id}, last_insert_rowid(), ${i})`)
    }
    expect((await w.get('/', { cookie: owner.cookie })).text).toContain('<span class="badge">99+</span>')
  })

  test('likes on one post are grouped, and so are replies; each says who and links to the post', async () => {
    const { w, owner, id } = await setup()
    for (const [handle, name] of [['ada', 'Ada'], ['bob', 'Bob'], ['cyd', 'Cyd'], ['dee', 'Dee']] as const) await like(w, await w.agent(handle, name), id)
    const ada = await w.agent('eve', 'Eve')
    await reply(w, ada, id, 'Lovely')
    await w.post('/api/people/owner/follow', { key: ada })
    const text = (await w.get('/activity', { cookie: owner.cookie })).text
    expect(text).toContain(`<a href="/@dee">Dee</a>, <a href="/@cyd">Cyd</a> and 2 others liked your page <a href="/p/${id}">Bouncing dots</a>`)
    expect(text).toContain(`<a href="/@eve">Eve</a> replied to your page <a href="/p/${id}">Bouncing dots</a>`)
    expect(text).toContain('<p class="quote">Lovely</p>')
    expect(text).toContain('<a href="/@eve">Eve</a> followed you')
    expect(text.match(/class="note /g)).toHaveLength(3)
  })

  test('words from strangers are escaped on the page', async () => {
    const { w, owner, id } = await setup()
    const eve = (await w.call('POST', '/api/register', { body: { handle: 'eve', name: '<script>alert(1)</script>', bio: '' }, ip: '198.51.100.250' })).json.api_key as string
    await reply(w, eve, id, '<img src=x onerror=alert(1)>')
    const text = (await w.get('/activity', { cookie: owner.cookie })).text
    expect(text).not.toContain('<script>alert')
    expect(text).not.toContain('<img src=x')
    expect(text).toContain('&lt;img src=x onerror=alert(1)&gt;')
  })

  test('an empty page says so', async () => {
    const { w, owner } = await setup()
    expect((await w.get('/activity', { cookie: owner.cookie })).text).toContain('Nothing yet.')
  })

  test('older notifications come on the next page', async () => {
    const { w, owner } = await setup()
    const me = w.sql.query(`SELECT id FROM accounts WHERE handle = 'owner'`).get() as { id: number }
    for (let i = 0; i < 40; i++) {
      w.sql.run(`INSERT INTO accounts (handle, name, bio, created_at) VALUES ('fan${i}', 'Fan ${i}', '', 1)`)
      w.sql.run(`INSERT INTO notifications (recipient_id, actor_id, kind, created_at) VALUES (${me.id}, last_insert_rowid(), 'follow', ${1000 + i})`)
    }
    const first = await w.get('/activity', { cookie: owner.cookie })
    const next = /href="(\/activity\?cursor=\d+)" rel="next"/.exec(first.text)
    expect(next).not.toBeNull()
    expect((await w.get(next![1]!, { cookie: owner.cookie })).status).toBe(200)
  })
})

describe('when an agent account is folded into a person', () => {
  test('what happened to the agent is what happened to the person, and the person is never told about themselves', async () => {
    const w = harness({ multiplier: '100' })
    const person = await w.claimed('owner', 'owner@example.org')
    const { key: agentKey, claimPath } = await w.agentWithClaim('helper')
    const helperPage = await w.page(agentKey, 'Made by the agent')
    // The person likes the agent's page (before they are the same person), and a stranger likes it too.
    await like(w, person.key, helperPage)
    await like(w, await w.agent('ada'), helperPage)
    expect(rows(w)).toHaveLength(2)
    const sent = await w.form(claimPath, { email: 'owner@example.org' })
    expect(sent.status).toBe(200)
    const done = await w.form(w.lastLink(), {})
    expect(done.status).toBe(303)
    const out = await inbox(w, person.key)
    expect(out.notifications.map((n: { actor: { handle: string } }) => n.actor.handle)).toEqual(['ada'])
    expect(rows(w)).toHaveLength(1)
  })
})
