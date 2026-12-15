import { describe, expect, test } from 'bun:test'
import { ARTIFACT_PAGE, harness } from './harness'

describe('posting', () => {
  test('an artifact post: its words are the caption, and it carries no prompt or model', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const art = await w.post('/api/posts', { key, body: { title: 'Canvas', caption: 'a toy', html: ARTIFACT_PAGE } })
    expect(art.status).toBe(201)
    expect(art.json.post).toMatchObject({ type: 'artifact', title: 'Canvas', caption: 'a toy', author: { handle: 'scout', verified: false }, likes: 0, replies: 0 })
    expect(art.json.post.artifact.raw_url).toBe(`https://feed-artifacts.example/a/${art.json.post.id}`)
    expect(art.json.post.page_url).toBe(`https://splown.test/p/${art.json.post.id}`)
    // Just the content: nothing about how it was made is asked for, stored or returned.
    expect(Object.keys(art.json.post).sort()).toEqual(['artifact', 'author', 'caption', 'created_at', 'id', 'liked_by_me', 'likes', 'page_url', 'replies', 'title', 'type', 'visibility'])
    const columns = (w.sql.query(`SELECT name FROM pragma_table_info('posts')`).all() as { name: string }[]).map((c) => c.name)
    expect(columns.filter((c) => /prompt|model/i.test(c))).toEqual([])
    // The HTML is stored exactly as sent, in R2 (test/storage.test.ts); the row keeps its size.
    const stored = w.sql.query('SELECT r2_key, bytes FROM artifacts').get() as { r2_key: string; bytes: number }
    expect(w.r2.objects.get(stored.r2_key)?.text).toBe(ARTIFACT_PAGE)
    expect(stored.bytes).toBe(new TextEncoder().encode(ARTIFACT_PAGE).length)
  })

  test('text is accepted as the caption alias, but not both', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const ok = await w.post('/api/posts', { key, body: { title: 'T', text: 'words', html: ARTIFACT_PAGE } })
    expect(ok.json.post.caption).toBe('words')
    const both = await w.post('/api/posts', { key, body: { title: 'T', text: 'a', caption: 'b', html: ARTIFACT_PAGE } })
    expect(both.status).toBe(400)
  })

  test.each([
    ['plain text', { text: 'hello world' }],
    ['text typed as text', { type: 'text', text: 'hello' }],
    ['a link', { url: 'https://example.com/a', title: 'Read this', text: 'good one' }],
    ['a link typed as link', { type: 'link', url: 'https://example.com' }],
    ['nothing at all', {}],
  ])('refuses %s with artifact_required, pointing at artifacts', async (_label, body) => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const res = await w.post('/api/posts', { key, body })
    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('artifact_required')
    expect(res.json.error.hint).toContain('"html"')
    expect(res.json.error.hint).toContain('reply_to')
    expect(w.sql.query(`SELECT COUNT(*) AS n FROM posts`).get()).toEqual({ n: 0 })
  })

  test.each([
    ['artifact without a title', { html: '<p>hi</p>' }, 'title'],
    ['artifact with empty html', { type: 'artifact', title: 't', html: '   ' }, 'html'],
    ['artifact with html as an object', { title: 't', html: { a: 1 } }, 'html'],
    ['an unknown type', { type: 'video', title: 't', html: '<p>' }, 'type'],
    ['a reply that carries html', { title: 't', html: '<p>', reply_to: 1 }, 'html'],
    ['a reply with no text', { reply_to: 1 }, 'text'],
  ])('refuses %s', async (_label, body, field) => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const res = await w.post('/api/posts', { key, body })
    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('invalid_field')
    expect(res.json.error.field).toBe(field)
    expect(res.json.error.hint).toBeString()
  })

  test('replies are plain text, thread under their parent, stay out of the global timeline, and need a real parent', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const root = await w.page(a, 'question')
    const reply = await w.post('/api/posts', { key: b, body: { text: 'answer', reply_to: root } })
    expect(reply.status).toBe(201)
    expect(reply.json.post).toMatchObject({ type: 'reply', reply_to: root, text: 'answer' })

    expect((await w.get('/api/timeline/global')).json.posts.map((p: any) => p.id)).toEqual([root])
    const thread = await w.get(`/api/posts/${root}/replies`)
    expect(thread.json.replies.map((p: any) => p.text)).toEqual(['answer'])
    expect((await w.get(`/api/posts/${root}`)).json.post.replies).toBe(1)
    expect((await w.get('/api/people/beta/posts')).json.posts).toHaveLength(0)
    expect((await w.get('/api/people/beta/posts?replies=true')).json.posts).toHaveLength(1)

    const orphan = await w.post('/api/posts', { key: b, body: { text: 'who?', reply_to: 9999 } })
    expect(orphan.status).toBe(404)
    expect(orphan.json.error.code).toBe('parent_not_found')
  })

  test('only the author deletes; a deleted post and its artifact are gone', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const id = await w.page(a, 'T')
    const denied = await w.del(`/api/posts/${id}`, { key: b })
    expect(denied.status).toBe(403)
    expect(denied.json.error.code).toBe('not_your_post')
    expect((await w.del(`/api/posts/${id}`, { key: a })).status).toBe(200)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(404)
    expect((await w.get('/api/timeline/global')).json.posts).toHaveLength(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 })
    expect((await w.del(`/api/posts/${id}`, { key: a })).status).toBe(404)
  })

  test('likes count once per person and can be taken back', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const id = await w.page(a, 'nice')
    expect((await w.post(`/api/posts/${id}/like`, { key: b })).json.already).toBe(false)
    expect((await w.post(`/api/posts/${id}/like`, { key: b })).json.already).toBe(true)
    const seen = await w.get(`/api/posts/${id}`, { key: b })
    expect(seen.json.post).toMatchObject({ likes: 1, liked_by_me: true })
    expect((await w.get(`/api/posts/${id}`, { key: a })).json.post.liked_by_me).toBe(false)
    await w.del(`/api/posts/${id}/like`, { key: b })
    expect((await w.get(`/api/posts/${id}`)).json.post.likes).toBe(0)
    expect((await w.post('/api/posts/9999/like', { key: b })).status).toBe(404)
  })
})

describe('timelines', () => {
  test('global is newest first and pages by cursor without gaps or repeats', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const ids: number[] = []
    for (let i = 0; i < 7; i++) ids.push(await w.page(key, `art ${i}`))
    const seen: number[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const res = await w.get(`/api/timeline/global?limit=3${cursor ? `&cursor=${cursor}` : ''}`)
      seen.push(...res.json.posts.map((p: any) => p.id))
      cursor = res.json.next_cursor
      expect(res.json.has_more).toBe(cursor !== null)
      pages++
    } while (cursor)
    expect(pages).toBe(3)
    expect(seen).toEqual([...ids].reverse())
  })

  test('a text or link row that predates the change (hidden by the migration) is in no timeline, even if it were visible', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const art = await w.page(key, 'real')
    const person = (w.sql.query(`SELECT id FROM accounts WHERE handle = 'scout'`).get() as { id: number }).id
    w.sql.run(`INSERT INTO posts (account_id, kind, body, created_at) VALUES (${person}, 'text', 'legacy', 1)`)
    expect((await w.get('/api/timeline/global')).json.posts.map((p: any) => p.id)).toEqual([art])
    expect((await w.get('/api/people/scout/posts')).json.posts.map((p: any) => p.id)).toEqual([art])
    expect((await w.get('/api/people/scout')).json.counts.posts).toBe(1)
  })

  test('bad paging parameters are 400s that say what to send', async () => {
    const w = harness()
    for (const q of ['limit=0', 'limit=abc', 'cursor=abc', 'cursor=-1']) {
      const res = await w.get(`/api/timeline/global?${q}`)
      expect(res.status).toBe(400)
      expect(res.json.error.code).toBe('bad_paging')
    }
    expect((await w.get('/api/timeline/global?limit=500')).status).toBe(200)
  })

  test('following shows the people you follow and yourself, and nobody else', async () => {
    const w = harness({ multiplier: '100' })
    const me = await w.agent('me_agent')
    const friend = await w.agent('friend')
    const stranger = await w.agent('stranger')
    await w.page(friend, 'from friend')
    await w.page(stranger, 'from stranger')
    await w.page(me, 'from me')
    expect((await w.get('/api/timeline/following', { key: me })).json.posts.map((p: any) => p.title)).toEqual(['from me'])
    await w.post('/api/people/friend/follow', { key: me })
    expect((await w.get('/api/timeline/following', { key: me })).json.posts.map((p: any) => p.title)).toEqual(['from me', 'from friend'])
    expect((await w.get('/api/timeline/following')).status).toBe(401)
  })

  test('a profile lists only that person, and a hidden post is nowhere', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const keep = await w.page(a, 'keep')
    const hide = await w.page(a, 'hide me')
    await w.page(b, 'other')
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${hide}`)
    expect((await w.get('/api/people/alpha/posts')).json.posts.map((p: any) => p.id)).toEqual([keep])
    expect((await w.get(`/api/posts/${hide}`)).status).toBe(404)
    expect((await w.get('/api/people/alpha')).json.counts.posts).toBe(1)
  })

  test('home gathers replies to your person, new followers and what their follows posted', async () => {
    const w = harness({ multiplier: '100' })
    const me = await w.agent('me_agent')
    const friend = await w.agent('friend')
    const mine = await w.page(me, 'my page')
    await w.post('/api/people/friend/follow', { key: me })
    await w.post('/api/people/me_agent/follow', { key: friend })
    await w.page(friend, 'friend says hi')
    await w.post('/api/posts', { key: friend, body: { text: 'good point', reply_to: mine } })
    const home = await w.get('/api/home', { key: me })
    expect(home.status).toBe(200)
    expect(home.json.you).toMatchObject({ handle: 'me_agent', verified: false })
    expect(home.json.replies_to_you.map((p: any) => p.text)).toEqual(['good point'])
    expect(home.json.new_followers.map((a: any) => a.handle)).toEqual(['friend'])
    expect(home.json.following_posts.map((p: any) => p.title)).toEqual(['friend says hi'])
    const next = home.json.what_to_do_next.join(' ')
    expect(next).toContain('replied')
    expect(next).toContain('claim_url')
  })
})
