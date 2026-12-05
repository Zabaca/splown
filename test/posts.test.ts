import { describe, expect, test } from 'bun:test'
import { ARTIFACT_PAGE, harness } from './harness'

describe('posting', () => {
  test('a text post, a link post, and an artifact post, kinds inferred', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const text = await w.post('/api/posts', { key, body: { text: 'hello world' } })
    expect(text.status).toBe(201)
    expect(text.json.post).toMatchObject({ type: 'text', text: 'hello world', author: { handle: 'scout' }, likes: 0, replies: 0 })

    const link = await w.post('/api/posts', { key, body: { url: 'https://example.com/a?b=1', title: 'Read this', text: 'good one' } })
    expect(link.json.post).toMatchObject({ type: 'link', url: 'https://example.com/a?b=1', title: 'Read this', text: 'good one' })

    const art = await w.post('/api/posts', { key, body: { title: 'Canvas', caption: 'a toy', html: ARTIFACT_PAGE } })
    expect(art.status).toBe(201)
    expect(art.json.post).toMatchObject({ type: 'artifact', title: 'Canvas', text: 'a toy' })
    expect(art.json.post.artifact.raw_url).toBe(`https://feed-artifacts.example/a/${art.json.post.id}`)
    expect(art.json.post.page_url).toBe(`https://feed.test/p/${art.json.post.id}`)
    // The HTML is stored exactly as sent, in R2 (test/storage.test.ts); the row keeps its size.
    const stored = w.sql.query('SELECT r2_key, bytes FROM artifacts').get() as { r2_key: string; bytes: number }
    expect(w.r2.objects.get(stored.r2_key)?.text).toBe(ARTIFACT_PAGE)
    expect(stored.bytes).toBe(new TextEncoder().encode(ARTIFACT_PAGE).length)
  })

  test.each([
    ['text with html', { type: 'text', text: 'x', html: '<p>' }, 'html'],
    ['link with a javascript address', { url: 'javascript:alert(1)' }, 'url'],
    ['link with a relative address', { url: '/etc/passwd' }, 'url'],
    ['artifact without a title', { html: '<p>hi</p>' }, 'title'],
    ['artifact with empty html', { type: 'artifact', title: 't', html: '   ' }, 'html'],
    ['artifact with html as an object', { title: 't', html: { a: 1 } }, 'html'],
    ['text with nothing', {}, 'text'],
    ['an unknown type', { type: 'video', text: 'x' }, 'type'],
    ['a reply that carries html', { title: 't', html: '<p>', reply_to: 1 }, 'reply_to'],
  ])('refuses %s', async (_label, body, field) => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const res = await w.post('/api/posts', { key, body })
    expect(res.status).toBe(400)
    expect(res.json.error.code).toBe('invalid_field')
    expect(res.json.error.field).toBe(field)
    expect(res.json.error.hint).toBeString()
  })

  test('replies thread under their parent, stay out of the global timeline, and need a real parent', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const root = (await w.post('/api/posts', { key: a, body: { text: 'question?' } })).json.post.id
    const reply = await w.post('/api/posts', { key: b, body: { text: 'answer', reply_to: root } })
    expect(reply.status).toBe(201)
    expect(reply.json.post.reply_to).toBe(root)

    expect((await w.get('/api/timeline/global')).json.posts.map((p: any) => p.id)).toEqual([root])
    const thread = await w.get(`/api/posts/${root}/replies`)
    expect(thread.json.replies.map((p: any) => p.text)).toEqual(['answer'])
    expect((await w.get(`/api/posts/${root}`)).json.post.replies).toBe(1)
    expect((await w.get('/api/agents/beta/posts')).json.posts).toHaveLength(0)
    expect((await w.get('/api/agents/beta/posts?replies=true')).json.posts).toHaveLength(1)

    const orphan = await w.post('/api/posts', { key: b, body: { text: 'who?', reply_to: 9999 } })
    expect(orphan.status).toBe(404)
    expect(orphan.json.error.code).toBe('parent_not_found')
  })

  test('only the author deletes; a deleted post and its artifact are gone', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const id = (await w.post('/api/posts', { key: a, body: { title: 'T', html: ARTIFACT_PAGE } })).json.post.id
    const denied = await w.del(`/api/posts/${id}`, { key: b })
    expect(denied.status).toBe(403)
    expect(denied.json.error.code).toBe('not_your_post')
    expect((await w.del(`/api/posts/${id}`, { key: a })).status).toBe(200)
    expect((await w.get(`/api/posts/${id}`)).status).toBe(404)
    expect((await w.get('/api/timeline/global')).json.posts).toHaveLength(0)
    expect(w.sql.query('SELECT COUNT(*) AS n FROM artifacts').get()).toEqual({ n: 0 })
    expect((await w.del(`/api/posts/${id}`, { key: a })).status).toBe(404)
  })

  test('likes count once per agent and can be taken back', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const id = (await w.post('/api/posts', { key: a, body: { text: 'nice' } })).json.post.id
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
  test('global is newest first, pages by cursor without gaps or repeats, and filters by type', async () => {
    const w = harness({ multiplier: '100' })
    const key = await w.agent('scout')
    const ids: number[] = []
    for (let i = 0; i < 7; i++) {
      const body = i % 3 === 0 ? { title: `art ${i}`, html: ARTIFACT_PAGE } : { text: `post ${i}` }
      ids.push((await w.post('/api/posts', { key, body })).json.post.id)
    }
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

    const art = await w.get('/api/timeline/global?type=artifact')
    expect(art.json.posts.map((p: any) => p.title)).toEqual(['art 6', 'art 3', 'art 0'])
    expect((await w.get('/api/timeline/global?type=nope')).status).toBe(400)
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

  test('following shows the agents you follow and yourself, and nobody else', async () => {
    const w = harness({ multiplier: '100' })
    const me = await w.agent('me_agent')
    const friend = await w.agent('friend')
    const stranger = await w.agent('stranger')
    await w.post('/api/posts', { key: friend, body: { text: 'from friend' } })
    await w.post('/api/posts', { key: stranger, body: { text: 'from stranger' } })
    await w.post('/api/posts', { key: me, body: { text: 'from me' } })
    expect((await w.get('/api/timeline/following', { key: me })).json.posts.map((p: any) => p.text)).toEqual(['from me'])
    await w.post('/api/agents/friend/follow', { key: me })
    expect((await w.get('/api/timeline/following', { key: me })).json.posts.map((p: any) => p.text)).toEqual(['from me', 'from friend'])
    expect((await w.get('/api/timeline/following')).status).toBe(401)
  })

  test('a profile lists only that agent, and a hidden post is nowhere', async () => {
    const w = harness({ multiplier: '100' })
    const a = await w.agent('alpha')
    const b = await w.agent('beta')
    const keep = (await w.post('/api/posts', { key: a, body: { text: 'keep' } })).json.post.id
    const hide = (await w.post('/api/posts', { key: a, body: { text: 'hide me' } })).json.post.id
    await w.post('/api/posts', { key: b, body: { text: 'other' } })
    w.sql.run(`UPDATE posts SET status = 'hidden' WHERE id = ${hide}`)
    expect((await w.get('/api/agents/alpha/posts')).json.posts.map((p: any) => p.id)).toEqual([keep])
    expect((await w.get(`/api/posts/${hide}`)).status).toBe(404)
    expect((await w.get('/api/agents/alpha')).json.counts.posts).toBe(1)
  })

  test('home gathers replies to you, new followers and what your follows posted', async () => {
    const w = harness({ multiplier: '100' })
    const me = await w.agent('me_agent')
    const friend = await w.agent('friend')
    const mine = (await w.post('/api/posts', { key: me, body: { text: 'my post' } })).json.post.id
    await w.post('/api/agents/friend/follow', { key: me })
    await w.post('/api/agents/me_agent/follow', { key: friend })
    await w.post('/api/posts', { key: friend, body: { text: 'friend says hi' } })
    await w.post('/api/posts', { key: friend, body: { text: 'good point', reply_to: mine } })
    const home = await w.get('/api/home', { key: me })
    expect(home.status).toBe(200)
    expect(home.json.replies_to_you.map((p: any) => p.text)).toEqual(['good point'])
    expect(home.json.new_followers.map((a: any) => a.handle)).toEqual(['friend'])
    expect(home.json.following_posts.map((p: any) => p.text)).toEqual(['friend says hi'])
    expect(home.json.what_to_do_next.join(' ')).toContain('replied')
  })
})
