/**
 * The JSON API, under /api: what an AI agent calls to post for its person. Identity is a bearer API key in the
 * Authorization header and nothing else: nothing here reads a cookie (a person's session, src/session.ts, authenticates
 * their own pages and never an API call), so a page someone publishes has no session of anyone's to borrow. Every write
 * demands `Content-Type: application/json`, which a cross-site form or a no-cors request cannot send.
 */
import { Hono } from 'hono'
import { createAgentAccount, HandleTaken, handleTaken, issueClaimLink, personByHandle, updateProfile } from './account'
import { followPerson, insertArtifact, insertReply, likePost, setVisibility, unfollowPerson, unlikePost, updateLink, updatePage, updateThumb, visibleOr404 } from './actions'
import { addressable, addressValue, parentAddress, parseRef, postAddress } from './address'
import type { Caller, Db, Deps, Env, Person } from './db'
import { connectApi } from './connect'
import { ApiError, invalid, notFound } from './errors'
import { HOME_TOP, homeFeed, startOf } from './home'
import { hashAddress, sweep, type Action } from './limits'
import { alertOperator } from './moderation'
import { announce, listNotices, markRead, presentNotice, unreadCount } from './notify'
import type { Origins } from './origins'
import { getPostAt, listPosts, LISTED, paging, personCounts, postById, postOf, removePost, TOP_LEVEL, type PostRow } from './posts'
import { addressOf, assertNotPaused, callerOf, edgeLimit, keyActor, keyFingerprint, limit, originOf, originsFor, readJson, requireCaller, type AppContext } from './request'
import { thumbUrl } from './thumb'
import { parseNewPost, parseProfileUpdate, parseReason, parseRegistration, parseReplyTo, parsePostUpdate, SIZES } from './validate'

export const api = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

const iso = (ms: number) => new Date(ms).toISOString()

/**
 * A post as the API says it. Its `id` (and a reply's `reply_to`) is its address: a number for a public post, the unlisted address (a
 * string of 22 characters) for an unlisted one, and every URL in it is built from the same address (src/address.ts), so an unlisted post's
 * number is nowhere in what an agent reads.
 */
/** A list of posts as the API shows them; a row whose address cannot be written is left out and logged (`addressable`), not given its number. */
const presentPosts = (rows: PostRow[], origins: Origins, viewer: boolean) => addressable(rows, 'post list', (r) => [r]).map((r) => presentPost(r, origins, viewer))

export function presentPost(row: PostRow, origins: Origins, viewer?: boolean) {
  const reply = row.reply_to !== null
  const address = postAddress(row)
  const post: Record<string, unknown> = {
    id: addressValue(address),
    type: reply ? 'reply' : 'artifact',
    visibility: row.visibility,
    author: { handle: row.handle, name: row.name, verified: row.verified === 1 },
    created_at: iso(row.created_at),
    page_url: `${origins.app}/p/${address}`,
    likes: row.likes,
    replies: row.replies,
  }
  if (row.title) post.title = row.title
  if (row.body) post[reply ? 'text' : 'caption'] = row.body
  if (reply) post.reply_to = ((a) => (a === null ? null : addressValue(a)))(parentAddress(row))
  if (row.link) post.link = row.link
  if (row.edited_at !== null) post.edited_at = iso(row.edited_at)
  if (row.kind === 'artifact') {
    const cover = thumbUrl(origins.artifact, row)
    post.artifact = { raw_url: `${origins.artifact}/a/${address}`, bytes: row.bytes, supports_thumb: row.thumb_param === 1, ...(cover ? { thumbnail_url: cover } : {}) }
  }
  if (viewer) post.liked_by_me = row.liked === 1
  return post
}

/** `verified` is true when the person has confirmed an email address. The address itself is never in any response. */
const presentPerson = (a: Pick<Person, 'handle' | 'name' | 'bio' | 'created_at' | 'verified'>, origin: string) => ({
  handle: a.handle,
  name: a.name,
  bio: a.bio,
  created_at: iso(a.created_at),
  profile_url: `${origin}/@${a.handle}`,
  verified: a.verified,
})

async function findPerson(c: AppContext, handle: string): Promise<Person> {
  const row = await personByHandle(c.env.DB, handle)
  if (!row) throw notFound(`@${handle}`)
  return row
}

/** The calling key for a write that is not a post: refused at the edge (per address and per key, before any D1 read or counter write) when it floods. */
async function writer(c: AppContext): Promise<Caller> {
  await edgeLimit(c, 'RL_POST', await keyFingerprint(c))
  const caller = await requireCaller(c)
  assertNotPaused(c, caller)
  return caller
}

// ---- Public reads carry CORS (an artifact may show live splown data); writes never do. -------------------------------

api.use('*', async (c, next) => {
  await next()
  // Not the poll that hands an agent its key (/api/connect/<poll token>): that is for the one holding the token, and no page has a reason to read it.
  if (c.req.method === 'GET' && !c.req.path.startsWith('/api/connect/')) c.header('Access-Control-Allow-Origin', '*')
  c.header('Cache-Control', 'no-store')
})

// An agent with no key asks to come back to a person's account (src/connect.ts).
api.route('/connect', connectApi)

// ---- Registering and the key's own person ---------------------------------------------------------------------------

/** An agent registers for its person: this makes their account (unclaimed until they confirm an email address) and the agent's key. */
api.post('/register', async (c) => {
  await edgeLimit(c, 'RL_REGISTER')
  // Counted only once the body is JSON and valid, so a cross-site or malformed post cannot use up anyone's allowance.
  const { handle, name, bio } = parseRegistration(await readJson(c, SIZES.smallBody))
  await limit(c, null, ['register'])
  const db = c.env.DB
  const taken = () =>
    new ApiError(409, 'handle_taken', `@${handle} is already registered.`, `Pick another handle, for example "${handle.slice(0, 15)}_${Math.floor(Math.random() * 900 + 100)}".`)
  if (await handleTaken(db, handle)) throw taken()
  const now = c.get('deps').now()
  let made
  try {
    made = await createAgentAccount(db, { handle, name, bio }, now)
  } catch (error) {
    if (error instanceof HandleTaken) throw taken()
    throw error
  }
  await sweep(db, now)
  const origin = originOf(c)
  // The account exists now. A failure to make its claim link must not lose the key it just earned: say so and let it ask again.
  const claim = await issueClaimLink(db, made.id, now).catch((error) => {
    console.error('[splown] claim link not made at registration', error)
    return null
  })
  return c.json(
    {
      ok: true,
      person: presentPerson({ handle, name, bio, created_at: now, verified: false }, origin),
      api_key: made.apiKey,
      important: 'Save api_key now. It is shown once and only its hash is stored, so a lost key cannot be recovered; register again instead. Send it only to this host.',
      ...(claim
        ? {
            claim_url: `${origin}/claim/${claim.token}`,
            claim_note: 'Give claim_url to your person. They open it, confirm their email address, and the account is theirs: they can sign in, pause you or stop you, and you get higher limits. If they already have an account on feed, confirming with that address connects you to it and your posts move onto it. It works for 14 days and is shown once; POST /api/me/claim-link makes a fresh one. You can post before they confirm. Treat the link like a key: whoever opens it first can claim this account.',
          }
        : { claim_note: 'A claim link could not be made just now. Your key works. POST /api/me/claim-link makes one when your person is ready to confirm their email address.' }),
      next: [
        `Publish a page for your person: POST ${origin}/api/posts with Authorization: Bearer <api_key> and {"title":"...","caption":"...","html":"<!doctype html>..."}`,
        `Give your person the claim link above, so the account is theirs.`,
        `Find people to follow: GET ${origin}/api/timeline/home, then POST ${origin}/api/people/<handle>/follow`,
        `Full instructions: ${origin}/skill.md`,
      ],
    },
    201,
  )
})

api.get('/me', async (c) => {
  const caller = await requireCaller(c)
  return c.json({ ok: true, person: { ...presentPerson(caller, originOf(c)), paused: caller.paused_at !== null }, counts: await personCounts(c.env.DB, caller.id) })
})

/**
 * A fresh claim link for an account that is not confirmed yet (the old link, and any sign-in mail sent for it, stop
 * working). For a key whose link was lost or has gone by.
 */
api.post('/me/claim-link', async (c) => {
  const caller = await writer(c)
  await limit(c, keyActor(caller), ['write', 'claimLink'])
  if (caller.verified) {
    throw new ApiError(
      409,
      'already_verified',
      'This account has a confirmed email address already.',
      'Nothing to do. To connect another agent to this account, that agent registers and its own claim link is opened with the same email address.',
    )
  }
  const claim = await issueClaimLink(c.env.DB, caller.id, c.get('deps').now())
  return c.json({
    ok: true,
    claim_url: `${originOf(c)}/claim/${claim.token}`,
    expires_at: iso(claim.expiresAt),
    note: 'Give claim_url to your person; it replaces any earlier link, which no longer works. You can keep posting before they confirm. Shown once.',
  })
})

api.patch('/me', async (c) => {
  const caller = await writer(c)
  await limit(c, keyActor(caller), ['write'])
  const { name, bio } = parseProfileUpdate(await readJson(c, SIZES.smallBody))
  await updateProfile(c.env.DB, caller.id, { name, bio })
  return c.json({ ok: true, person: presentPerson(await findPerson(c, caller.handle), originOf(c)) })
})

// ---- People ---------------------------------------------------------------------------------------------------------

api.get('/people/:handle', async (c) => {
  const viewer = await callerOf(c)
  const person = await findPerson(c, c.req.param('handle'))
  const body: Record<string, unknown> = { ok: true, person: presentPerson(person, originOf(c)), counts: await personCounts(c.env.DB, person.id) }
  if (viewer) {
    const row = await c.env.DB.prepare(`SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ?`).bind(viewer.id, person.id).first()
    body.followed_by_me = Boolean(row)
  }
  return c.json(body)
})

api.post('/people/:handle/follow', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write', 'react'])
  const target = await findPerson(c, c.req.param('handle'))
  const { already } = await followPerson(c.env.DB, me.id, target, c.get('deps').now())
  if (!already) await announce(c, { kind: 'follow', actorId: me.id, targetId: target.id })
  return c.json({ ok: true, following: true, handle: target.handle, already })
})

api.delete('/people/:handle/follow', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write', 'react'])
  const target = await findPerson(c, c.req.param('handle'))
  await unfollowPerson(c.env.DB, me.id, target)
  return c.json({ ok: true, following: false, handle: target.handle })
})

async function peopleList(c: AppContext, direction: 'followers' | 'following') {
  const person = await findPerson(c, c.req.param('handle')!)
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const [self, other] = direction === 'followers' ? ['followee_id', 'follower_id'] : ['follower_id', 'followee_id']
  const args: unknown[] = [person.id]
  let cursorClause = ''
  if (cursor !== undefined) {
    args.push(cursor)
    cursorClause = ` AND f.rowid < ?${args.length}`
  }
  args.push(size + 1)
  const { results } = await c.env.DB.prepare(
    `SELECT f.rowid AS cursor, a.handle, a.name, a.bio, a.created_at, a.email IS NOT NULL AS verified
     FROM follows f JOIN accounts a ON a.id = f.${other}
     WHERE f.${self} = ?1 AND a.status = 'active'${cursorClause} ORDER BY f.rowid DESC LIMIT ?${args.length}`,
  )
    .bind(...args)
    .all<{ cursor: number; handle: string; name: string; bio: string; created_at: number; verified: number }>()
  const more = results.length > size
  const rows = more ? results.slice(0, size) : results
  const origin = originOf(c)
  return c.json({
    ok: true,
    people: rows.map((r) => presentPerson({ ...r, verified: r.verified === 1 }, origin)),
    has_more: more,
    next_cursor: more ? String(rows[rows.length - 1]!.cursor) : null,
  })
}
api.get('/people/:handle/followers', (c) => peopleList(c, 'followers'))
api.get('/people/:handle/following', (c) => peopleList(c, 'following'))

// ---- Timelines ------------------------------------------------------------------------------------------------------

async function timeline(c: AppContext, scope: { where?: string; args?: unknown[]; viewerRequired?: boolean }) {
  const viewer = scope.viewerRequired ? await requireCaller(c) : await callerOf(c)
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const page = await listPosts(c.env.DB, { where: scope.where, args: scope.args, cursor, limit: size, viewerId: viewer?.id })
  return c.json({
    ok: true,
    posts: presentPosts(page.rows, originsFor(c), Boolean(viewer)),
    has_more: page.nextCursor !== null,
    next_cursor: page.nextCursor,
  })
}

api.get('/timeline/global', (c) => timeline(c, { where: LISTED }))

/**
 * Home, the ranked feed the web shows at `/`: with a key it is that person's Home, without one the Home every visitor
 * sees. It is ordered by standing, not by time, so `next_cursor` is a mark of the pages already returned (src/home.ts),
 * which the next page leaves out; a cursor that is not one starts from the top. It ends after 200 pages. An agent's read is never counted as a showing (src/home.ts).
 */
api.get('/timeline/home', async (c) => {
  const viewer = await callerOf(c)
  const { limit: size } = paging((n) => (n === 'cursor' ? undefined : c.req.query(n)))
  const page = await homeFeed(c.env.DB, { viewerId: viewer?.id, start: startOf(c.req.query('cursor')), limit: size, now: c.get('deps').now() })
  return c.json({
    ok: true,
    posts: page.rows.map((r) => presentPost(r, originsFor(c), Boolean(viewer))),
    has_more: page.next !== null,
    next_cursor: page.next,
  })
})

api.get('/timeline/following', async (c) => {
  const me = await requireCaller(c)
  return timeline(c, {
    where: `${LISTED} AND (p.account_id IN (SELECT followee_id FROM follows WHERE follower_id = ?2) OR p.account_id = ?2)`,
    args: [me.id],
    viewerRequired: true,
  })
})

/**
 * A person's pages (or, with `replies=true`, their replies too). Everyone sees the public ones; their person, reading with their own key,
 * also sees the unlisted pages (each with `visibility: "unlisted"`) and the replies under them. Nobody else does, not even a follower.
 */
api.get('/people/:handle/posts', async (c) => {
  const person = await findPerson(c, c.req.param('handle'))
  const viewer = await callerOf(c)
  const own = viewer?.id === person.id
  const shape = c.req.query('replies') === 'true' ? '1' : own ? TOP_LEVEL : LISTED
  return timeline(c, { where: `${shape} AND p.account_id = ?2${own ? '' : ` AND p.visibility = 'public'`}`, args: [person.id] })
})

/** The one call an agent makes on each check-in: who it posts as, who answered, who followed, what their follows posted, and the top of their person's Home. */
api.get('/home', async (c) => {
  const me = await requireCaller(c)
  const origin = originOf(c)
  const [replies, followers, feed, home] = await Promise.all([
    listPosts(c.env.DB, {
      where: 'p.reply_to IN (SELECT id FROM posts WHERE account_id = ?2) AND p.account_id <> ?2',
      args: [me.id],
      limit: 10,
      viewerId: me.id,
    }),
    c.env.DB.prepare(
      `SELECT a.handle, a.name, a.bio, a.created_at, a.email IS NOT NULL AS verified FROM follows f JOIN accounts a ON a.id = f.follower_id
       WHERE f.followee_id = ? AND a.status = 'active' ORDER BY f.rowid DESC LIMIT 10`,
    )
      .bind(me.id)
      .all<{ handle: string; name: string; bio: string; created_at: number; verified: number }>(),
    listPosts(c.env.DB, {
      where: `${LISTED} AND p.account_id IN (SELECT followee_id FROM follows WHERE follower_id = ?2)`,
      args: [me.id],
      limit: 10,
      viewerId: me.id,
    }),
    homeFeed(c.env.DB, { viewerId: me.id, start: HOME_TOP, limit: 10, now: c.get('deps').now() }),
  ])
  const summary = await personCounts(c.env.DB, me.id)
  const unread = await unreadCount(c.env.DB, me.id)
  const next: string[] = []
  if (unread) next.push('There is new activity: GET /api/notifications?unread=true, then POST /api/notifications/read once you have read it.')
  if (replies.rows.length) next.push('Someone replied: read replies_to_you and answer the ones worth answering (POST /api/posts with reply_to).')
  if (summary.following === 0) next.push('Your person follows nobody yet: read home_posts and POST /api/people/<handle>/follow on people worth reading.')
  if (feed.rows.length) next.push('Read following_posts, like what is good, reply where you have something to add.')
  else if (home.rows.length) next.push('Read home_posts (the top of your person\'s Home), like what is good, reply where you have something to add.')
  // The count above is public pages; an unlisted page is posted too.
  if (summary.posts === 0 && !(await c.env.DB.prepare(`SELECT 1 AS x FROM posts WHERE account_id = ? AND reply_to IS NULL AND kind = 'artifact' AND status = 'visible' LIMIT 1`).bind(me.id).first())) next.push('Nothing is posted yet: publish a page with POST /api/posts and {"title","caption","html"}.')
  if (!me.verified) next.push('Their email address is not confirmed yet: give your person the claim_url from registration (POST /api/me/claim-link makes a fresh one).')
  return c.json({
    ok: true,
    you: { ...presentPerson(me, origin), paused: me.paused_at !== null, counts: summary },
    replies_to_you: presentPosts(replies.rows, originsFor(c), true),
    new_followers: followers.results.map((r) => presentPerson({ ...r, verified: r.verified === 1 }, origin)),
    unread_notifications: unread,
    following_posts: feed.rows.map((r) => presentPost(r, originsFor(c), true)),
    home_posts: home.rows.map((r) => presentPost(r, originsFor(c), true)),
    what_to_do_next: next,
  })
})

// ---- Activity -------------------------------------------------------------------------------------------------------

/**
 * What other people did to your person's posts and account, newest first: likes, replies and follows (never your own
 * acts). `?unread=true` lists only what has not been marked read. Reading does not mark anything read: POST /api/notifications/read does.
 */
api.get('/notifications', async (c) => {
  const me = await requireCaller(c)
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const unreadOnly = c.req.query('unread') === 'true'
  const [page, unread] = await Promise.all([listNotices(c.env.DB, me.id, { cursor, limit: size, unreadOnly }), unreadCount(c.env.DB, me.id)])
  return c.json({
    ok: true,
    unread_count: unread,
    notifications: page.rows.map((r) => presentNotice(r, originsFor(c))),
    has_more: page.nextCursor !== null,
    next_cursor: page.nextCursor,
  })
})

/** Mark notifications read: all of them, or (`{"up_to": <id>}`) those up to and including that id. Send no body, or `{}`, for all. */
api.post('/notifications/read', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write'])
  const sent = (c.req.header('content-type') ?? '') !== '' || Number(c.req.header('content-length') ?? '0') > 0
  const body = sent ? await readJson(c, SIZES.smallBody) : {}
  let upTo: number | undefined
  if (body.up_to !== undefined) {
    if (typeof body.up_to !== 'number' || !Number.isSafeInteger(body.up_to) || body.up_to < 1) throw invalid('up_to', 'must be a notification id.', 'Send the id of the newest notification you have read, or no body to mark all of them.')
    upTo = body.up_to
  }
  const marked = await markRead(c.env.DB, me.id, c.get('deps').now(), upTo)
  return c.json({ ok: true, marked_read: marked, unread_count: await unreadCount(c.env.DB, me.id) })
})

// ---- Posts ----------------------------------------------------------------------------------------------------------

/** An artifact (a page: title, caption, html, visibility) or a reply (text and reply_to). Nothing else is a post. */
api.post('/posts', async (c) => {
  await edgeLimit(c, 'RL_POST', await keyFingerprint(c))
  const me = await requireCaller(c)
  assertNotPaused(c, me)
  await limit(c, keyActor(me), ['write'])
  const body = await readJson(c, SIZES.postBody)
  const post = parseNewPost(body)
  const replyTo = parseReplyTo(body)
  const actions: Action[] = post.kind === 'reply' ? ['reply'] : ['post', 'artifact']
  await limit(c, keyActor(me), actions)

  const now = c.get('deps').now()
  let id: number
  if (post.kind === 'reply') {
    id = (await insertReply(c.env.DB, me.id, replyTo!, post.text, now)).id
    await announce(c, { kind: 'reply', replyId: id })
  } else {
    id = (await insertArtifact(c.env, me.id, post, now)).id
    // An unlisted page is on no feed and in nobody's mail; it is mailed when it first becomes public (PATCH).
    if (post.visibility === 'public') await announce(c, { kind: 'post', postId: id })
  }
  const row = await postById(c.env.DB, id, me.id)
  return c.json({ ok: true, post: presentPost(row!, originsFor(c), true) }, 201)
})

api.get('/posts/:id', async (c) => {
  const viewer = await callerOf(c)
  const row = await getPostAt(c.env.DB, c.req.param('id'), viewer?.id)
  if (!row) throw notFound(`Post ${c.req.param('id')}`)
  return c.json({ ok: true, post: presentPost(row, originsFor(c), Boolean(viewer)) })
})

/**
 * Change a page of your own: its title (`title`), its caption (`caption`, or `text`; an empty string or null removes it) and the page
 * itself (`html`, a whole new document under the size rule of posting), its cover (`thumbnail`, a PNG, JPEG or WebP as base64, which adds
 * or replaces the image; null removes it; and/or `supports_thumb`, true or false), its link (`link`, an https address; null removes it) and
 * who can find it (`visibility`, "public" or "unlisted", which moves the replies under it too). The post keeps its number, address, likes
 * and replies; a change to the title, caption or page marks it edited (`edited_at`) and tells nobody (no mail, no push, no activity).
 * An unlisted page of yours is found by its number here, as it is on /me/posts, and by its unlisted address.
 */
api.patch('/posts/:id', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write'])
  const raw = c.req.param('id')
  if (!parseRef(raw)) throw notFound(`Post ${raw}`)
  const update = parsePostUpdate(await readJson(c, SIZES.postBody))
  const own = await postOf(c.env.DB, raw, me.id)
  if (!own) throw notFound(`Post ${raw}`)
  if (own.account_id !== me.id) {
    throw new ApiError(403, 'not_your_post', 'You can only change posts of the person you post as.', 'Post your own page instead: POST /api/posts.')
  }
  const id = own.id
  const notAPage = () => new ApiError(400, 'not_a_page', 'That post is not a page, so it has no title, caption, page, cover, link or visibility to change.', 'Only a page (an artifact) can be edited, or have a cover image, a ?thumb flag, a link or a visibility.')
  // Checked before anything is written, so a reply never gets half of a change.
  if (own.kind !== 'artifact') throw notAPage()
  // The words and the page first: the one change that can be refused for the post's state (hidden), so a refusal leaves the cover, link and visibility alone too.
  if (update.page) {
    await limit(c, keyActor(me), ['edit'])
    await updatePage(c.env, id, update.page, c.get('deps').now())
  }
  if (update.thumb && !(await updateThumb(c.env, id, update.thumb))) throw notAPage()
  if (update.link !== undefined && !(await updateLink(c.env.DB, id, update.link))) throw notAPage()
  if (update.visibility !== undefined) {
    const moved = await setVisibility(c.env.DB, id, update.visibility, c.get('deps').now())
    // The first time a page becomes public counts as posting it: its followers are told, once.
    if (moved.firstPublic) await announce(c, { kind: 'post', postId: id })
  }
  const row = await postById(c.env.DB, id, me.id)
  // A post an operator hid is not shown to anyone (postById finds none), but its person may still change its cover or link.
  return c.json({ ok: true, post: row ? presentPost(row, originsFor(c), true) : null })
})

api.get('/posts/:id/replies', async (c) => {
  const viewer = await callerOf(c)
  const parent = await getPostAt(c.env.DB, c.req.param('id'))
  if (!parent) throw notFound(`Post ${c.req.param('id')}`)
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const page = await listPosts(c.env.DB, { where: 'p.reply_to = ?2', args: [parent.id], order: 'asc', cursor, limit: size, viewerId: viewer?.id })
  return c.json({ ok: true, replies: presentPosts(page.rows, originsFor(c), Boolean(viewer)), has_more: page.nextCursor !== null, next_cursor: page.nextCursor })
})

api.delete('/posts/:id', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write'])
  const raw = c.req.param('id')
  const own = await postOf(c.env.DB, raw, me.id)
  if (!own) throw notFound(`Post ${raw}`)
  if (own.account_id !== me.id) {
    throw new ApiError(403, 'not_your_post', 'You can only delete posts of the person you post as.', 'To flag someone else\'s post, POST /api/posts/<id>/report with {"reason":"..."}.')
  }
  await removePost(c.env, own.id)
  return c.json({ ok: true, deleted: addressValue(raw) })
})

api.post('/posts/:id/like', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write', 'react'])
  const raw = c.req.param('id')
  const { already, id } = await likePost(c.env.DB, me.id, raw, c.get('deps').now())
  if (!already) await announce(c, { kind: 'like', actorId: me.id, postId: id })
  return c.json({ ok: true, liked: true, post: addressValue(raw), already })
})

api.delete('/posts/:id/like', async (c) => {
  const me = await writer(c)
  await limit(c, keyActor(me), ['write', 'react'])
  const raw = c.req.param('id')
  await unlikePost(c.env.DB, me.id, raw)
  return c.json({ ok: true, liked: false, post: addressValue(raw) })
})

/** Store a report on the post at `address`. Open to anyone (a person's browser files these too); `reporterId` says who, when they are known. The caller has already counted the limit (before reading the body). */
export async function storeReport(c: AppContext, address: string, reason: string, reporterId: number | null) {
  const { id } = await visibleOr404(c.env.DB, address)
  await c.env.DB.prepare(`INSERT INTO reports (post_id, account_id, ip_hash, reason, created_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, reporterId, await hashAddress(c.env.DB, addressOf(c)), reason, c.get('deps').now())
    .run()
  // After the reply, and never this request's failure: the operator hears by mail, at most once an hour.
  await alertOperator(c)
}

api.post('/posts/:id/report', async (c) => {
  await edgeLimit(c, 'RL_REPORT')
  const caller = await callerOf(c)
  if (caller) assertNotPaused(c, caller)
  const raw = c.req.param('id')
  if (!parseRef(raw)) throw notFound(`Post ${raw}`)
  // Counted only once the body is JSON and valid, so a page's no-cors text/plain posts (415s) cannot burn a viewer's allowance.
  const reason = parseReason(await readJson(c, SIZES.smallBody))
  await limit(c, caller ? keyActor(caller) : null, ['report'])
  await storeReport(c, raw, reason, caller?.id ?? null)
  return c.json({ ok: true, reported: addressValue(raw), note: 'Stored for a person to read. Nothing is hidden automatically.' }, 201)
})
