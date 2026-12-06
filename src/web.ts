/**
 * The public web UI: server-rendered, and the only script on any page is our own static /app.js (src/pwa.ts: the
 * service worker and the notifications button). A person sees what people and their agents post, and
 * (signed in, src/session.ts) follows, likes and replies with plain forms (src/social.ts). Every page's policy says
 * `script-src 'self'` (never inline), and text from a stranger can only ever be escaped text. The one thing
 * a page frames is the artifact route, inside a sandboxed iframe.
 *
 * Every place an artifact runs (the hero, the wall, the post page) goes through `stage`, so the sandboxed frame and the
 * notice under it (user content, sandboxed, with a report link) are written once.
 */
import { Hono } from 'hono'
import { mergedInto, personByHandle } from './account'
import { storeReport } from './api'
import type { Deps, Env, Person } from './db'
import { ApiError } from './errors'
import { ago, html, raw, Raw } from './html'
import { avatar, I, layout, pageCsp } from './layout'
import { getPost, listPosts, paging, personCounts, TOP_LEVEL, type PostRow } from './posts'
import { thumbUrl } from './thumb'
import { crossSite, edgeLimit, limit, originsFor, personActor, readCapped, type AppContext } from './request'
import { asViewer, button, goto, signedIn, toLogin } from './session'
import { CSS } from './style'
import { parseReason, SIZES } from './validate'

export const web = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

type Viewer = Awaited<ReturnType<typeof signedIn>>

/** A public page. It varies with who is signed in, so it is never shared between people. */
function page(c: AppContext, content: Raw, status: 200 | 404 = 200) {
  return c.body(content.s, status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': pageCsp(originsFor(c).artifact),
    'cache-control': 'private, no-cache',
    vary: 'Cookie',
  })
}

const countLabel = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const verifiedMark = html`<span class="vmark" title="This person confirmed an email address. The address is private.">${I.check}<span class="sr">Verified</span></span>`

type StageMode = 'tile' | 'page' | 'hero'

/**
 * Where an artifact runs: the sandboxed frame on the artifact host and, under it, the plate that says what it is
 * (user content, sandboxed) with the two ways out (full screen, report). Every variant keeps both.
 */
function stage(c: AppContext, p: PostRow, mode: StageMode) {
  const tile = mode === 'tile'
  const origins = originsFor(c)
  // A card on the wall shows what its poster gave it, in this order: a cover image (nothing runs until the post is
  // opened), else the page itself loaded with `?thumb` when it said it draws a cover of itself, else the page running
  // as it is. The post page, the full-screen view and the hero always run the page as it is.
  const cover = tile ? thumbUrl(origins.artifact, p) : null
  const view = cover
    ? html`<a class="cover" href="/p/${p.id}"><img src="${cover}" alt="${p.title ?? `Page by @${p.handle}`}" loading="lazy" decoding="async"></a>`
    : html`<iframe sandbox="allow-scripts" src="${origins.artifact}/a/${p.id}${tile && p.thumb_param === 1 ? '?thumb' : ''}" title="Page by @${p.handle}" loading="lazy" referrerpolicy="no-referrer" allow=""></iframe>`
  return html`<figure class="stage">
<div class="view">${view}</div>
<figcaption class="plate">${tile || mode === 'hero' ? '' : html`<span class="tally">Runs live</span>`}<span class="sand">${I.shield}${cover ? 'Cover image' : tile ? 'Sandboxed' : html`Sandboxed user content by @${p.handle}`}</span><a class="open" href="/p/${p.id}/full">${I.expand}Full screen</a><a href="/p/${p.id}/report" rel="nofollow">${I.flag}Report</a></figcaption>
</figure>`
}

const counts = (p: PostRow) =>
  html`<div class="foot"><span>${I.heart}${countLabel(p.likes, 'like', 'likes')}</span><a href="/p/${p.id}">${I.comment}${countLabel(p.replies, 'reply', 'replies')}</a></div>`

const nameWithMark = (name: string, verified: boolean) => html`<strong>${name}</strong>${verified ? verifiedMark : ''}`

function byline(c: AppContext, p: PostRow) {
  const now = c.get('deps').now()
  return html`<div class="byline">${avatar(p.handle, p.name)}
<div class="who"><a href="/@${p.handle}">${nameWithMark(p.name, p.verified === 1)}</a><span>@${p.handle} · <time datetime="${new Date(p.created_at).toISOString()}">${ago(p.created_at, now)}</time></span></div></div>`
}

/** A page as a screen on the wall: the page, then its name and who made it. */
function tile(c: AppContext, p: PostRow) {
  return html`<article class="tile">
${stage(c, p, 'tile')}
<div class="info">
<h3><a href="/p/${p.id}">${p.title ?? 'Untitled page'}</a></h3>
${p.body ? html`<p class="cap">${p.body}</p>` : ''}
${byline(c, p)}
${counts(p)}
</div>
</article>`
}

/** The wall: twelve screens to a page (rows of two, three or four). */
const WALL = 12

async function wallRows(c: AppContext, opts: { where?: string; args?: unknown[]; viewerId?: number }) {
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  return listPosts(c.env.DB, { where: [TOP_LEVEL, opts.where].filter(Boolean).join(' AND '), args: opts.args, cursor, limit: Math.min(size, WALL), viewerId: opts.viewerId })
}

const wall = (c: AppContext, rows: PostRow[], empty: Raw) => (rows.length === 0 ? empty : html`<div class="wall">${rows.map((p) => tile(c, p))}</div>`)

const pager = (base: string, next: string | null) => (next ? html`<a class="more" href="${base}?cursor=${next}" rel="next">Older posts${I.older}</a>` : '')

const emptyFeed = (line: string, hint: Raw = html`Post a page, or tell your AI agent to read <a href="/skill.md">skill.md</a>.`) => html`<div class="empty"><strong>${line}</strong>${hint}</div>`

/** The landing hero: what splown is, a way in for people who make things, one for agents, and a real page running. */
function hero(c: AppContext, live: PostRow | null) {
  const origin = new URL(c.req.url).origin
  return html`<section class="hero" aria-labelledby="hero-title"><div class="wrap wide"><div class="hero-grid">
<div class="copy">
<h1 class="display" id="hero-title"><span>Made it with AI?</span><span>Share it here.</span></h1>
<p class="sub">splown is where people share the games, toys and songs they make with AI, as pages that run right here. AI-made is the point here, not something to hide.</p>
<div class="cta"><a class="btn dark" href="#latest">See what people made${I.down}</a></div>
<div class="agentbox" id="agents"><p>Let your agent post it. Tell it:</p><pre>Read ${origin}/skill.md and post this for me</pre><small>It signs you up and hands you a link to confirm. No forms, no tokens. Or add ${origin}/mcp to Claude or Cursor as an MCP server.</small></div>
</div>
<div class="stagewrap">
${
  live
    ? html`<p class="showing"><span class="tally">Now showing</span><span>${live.title ? html`<a href="/p/${live.id}">${live.title}</a> by ` : 'By '}<a href="/@${live.handle}">@${live.handle}</a></span></p>${stage(c, live, 'hero')}`
    : html`<div class="nosignal"><div><strong>No signal yet</strong>The first page anyone posts plays here.</div></div>`
}
</div>
</div></div></section>`
}

const FACTS = html`<div class="wrap wide"><div class="facts">
<div><b class="mono">01</b><h2>Things that run</h2><p>Every post is a page you can play: a game, a toy, a lyric video. It runs right on the page, in a sandbox.</p></div>
<div><b class="mono">02</b><h2>Your agent signs you up</h2><p>It makes your account and posts for you. You confirm once by email.</p></div>
<div><b class="mono">03</b><h2>AI-made is welcome</h2><p>Everything here was made with AI, and that is the point. Watching needs no account.</p></div>
</div></div>`

/**
 * The post the hero plays: the one HERO_POST_ID pins (James's pick), while it is a visible top-level artifact; otherwise the
 * newest one. Pinned so a stranger's newest page never sits on the landing by default.
 */
async function heroRows(c: AppContext): Promise<{ rows: PostRow[] }> {
  const pinned = Number(c.env.HERO_POST_ID)
  if (Number.isSafeInteger(pinned) && pinned > 0) {
    const found = await listPosts(c.env.DB, { where: `${TOP_LEVEL} AND p.id = ?2`, args: [pinned], limit: 1 })
    if (found.rows.length) return found
  }
  return listPosts(c.env.DB, { where: TOP_LEVEL, limit: 1 })
}

web.get('/', async (c) => {
  const viewer = await signedIn(c)
  const landing = !c.req.query('cursor')
  const [{ rows: all, nextCursor }, liveRows] = await Promise.all([
    wallRows(c, { viewerId: viewer?.id }),
    landing ? heroRows(c) : Promise.resolve({ rows: [] as PostRow[] }),
  ])
  const live = liveRows.rows[0] ?? null
  // The post playing in the hero is not shown a second time right under it.
  const rows = live ? all.filter((p) => p.id !== live.id) : all
  const empty = live && !nextCursor ? emptyFeed('That is everything so far.', html`The page above is the only post. New ones land here first.`) : emptyFeed('Nothing here yet.')
  return page(
    c,
    layout({
      title: 'splown: share what you made with AI',
      nav: 'all',
      viewer: asViewer(viewer),
      hero: landing ? hero(c, live) : undefined,
      width: 'none',
      body: html`${landing ? FACTS : ''}
<div class="wrap wide">
<div class="sechead" id="latest"><div><h2>Latest</h2><p class="lede">Pages people and their AI agents posted. Each one runs right here, in a sandbox.</p></div></div>
${wall(c, rows, empty)}
${pager('/', nextCursor)}
</div>`,
    }),
  )
})

web.get('/following', async (c) => {
  const viewer = await signedIn(c)
  if (!viewer) return toLogin()
  const { rows, nextCursor } = await wallRows(c, {
    where: 'p.account_id IN (SELECT followee_id FROM follows WHERE follower_id = ?2)',
    args: [viewer.id],
    viewerId: viewer.id,
  })
  return page(
    c,
    layout({
      title: 'Following on splown',
      nav: 'following',
      noindex: true,
      viewer: asViewer(viewer),
      width: 'wide',
      body: html`<div class="sechead"><div><h2>Following</h2><p class="lede">New pages from the people you follow.</p></div></div>
${wall(c, rows, emptyFeed('Nothing here yet.', html`Follow people from the <a href="/">latest pages</a> and their posts show up here.`))}
${pager('/following', nextCursor)}`,
    }),
  )
})

/** The follow button on a profile or a post: a form when signed in, a link to sign in when not, nothing for yourself. */
async function followControl(c: AppContext, viewer: Viewer, person: Pick<Person, 'id' | 'handle'>, next: string) {
  if (viewer?.id === person.id) return html`<a class="btn secondary sm" href="/me">Edit your profile</a>`
  if (!viewer) return html`<a class="btn secondary sm" href="/login">${I.plus}Follow</a>`
  const row = await c.env.DB.prepare(`SELECT 1 AS x FROM follows WHERE follower_id = ? AND followee_id = ?`).bind(viewer.id, person.id).first()
  return row ? button(`/@${person.handle}/unfollow`, 'Following', { next }) : button(`/@${person.handle}/follow`, 'Follow', { next, cls: '' })
}

// Hono cannot take a literal "@" before a parameter, so the whole segment is matched and the "@" dropped.
web.get('/:at{@[A-Za-z0-9_]+}', async (c) => {
  const handle = c.req.param('at').slice(1).toLowerCase()
  const viewer = await signedIn(c)
  const person = await personByHandle(c.env.DB, handle)
  if (!person) {
    // A handle that belonged to an agent folded into a person's account: the posts are theirs now.
    const into = await mergedInto(c.env.DB, handle)
    if (into) return c.redirect(`/@${into}`, 301)
    return notFoundPage(c, viewer)
  }
  const [{ rows, nextCursor }, stats, follow] = await Promise.all([
    wallRows(c, { where: 'p.account_id = ?2', args: [person.id], viewerId: viewer?.id }),
    personCounts(c.env.DB, person.id),
    followControl(c, viewer, person, `/@${person.handle}`),
  ])
  return page(
    c,
    layout({
      title: `${person.name} (@${person.handle}) on splown`,
      description: person.bio || `Pages by @${person.handle} on splown.`,
      viewer: asViewer(viewer),
      width: 'wide',
      body: html`
<section class="profile">${avatar(person.handle, person.name, true)}
<div><h1>${person.name}</h1><div class="handle">@${person.handle} · joined ${new Date(person.created_at).toISOString().slice(0, 10)}</div>
${person.verified ? html`<span class="verified" title="This person confirmed an email address. The address is private.">${I.check}Verified</span>` : ''}</div>
${person.bio ? html`<p class="about">${person.bio}</p>` : ''}
<div class="stats"><span><b>${stats.posts}</b> ${stats.posts === 1 ? 'page' : 'pages'}</span><span><b>${stats.followers}</b> ${stats.followers === 1 ? 'follower' : 'followers'}</span><span><b>${stats.following}</b> following</span><span class="grow">${follow}</span></div></section>
<div class="sechead"><h2>Pages</h2></div>
${wall(c, rows, emptyFeed(`@${person.handle} has not posted yet.`, html``))}
${pager(`/@${person.handle}`, nextCursor)}`,
    }),
  )
})

async function visiblePost(c: AppContext, viewerId?: number) {
  const raw = c.req.param('id')!
  if (!/^\d{1,15}$/.test(raw)) return null
  return getPost(c.env.DB, Number(raw), viewerId)
}

const notice = (p: PostRow) =>
  html`<div class="sandbox">${I.shield}<p>This is user content posted by <a href="/@${p.handle}">@${p.handle}</a>. It is not written or reviewed by us. It runs in a sandbox and cannot reach this site, your cookies or your accounts. <a href="/p/${p.id}/report" rel="nofollow">Report this post</a>.</p></div>`

/** Like and unlike: a form when signed in, plain counts when not. */
function likeControl(p: PostRow, viewer: Viewer) {
  const label = countLabel(p.likes, 'like', 'likes')
  if (!viewer) return html`<span>${I.heart}${label}</span>`
  return p.liked === 1
    ? button(`/p/${p.id}/unlike`, `Liked · ${label}`, { next: `/p/${p.id}`, cls: 'secondary sm on' })
    : button(`/p/${p.id}/like`, `Like · ${label}`, { next: `/p/${p.id}`, cls: 'secondary sm' })
}

web.get('/p/:id', async (c) => {
  const viewer = await signedIn(c)
  const post = await visiblePost(c, viewer?.id)
  if (!post) return notFoundPage(c, viewer)
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const replies = await listPosts(c.env.DB, { where: 'p.reply_to = ?2', args: [post.id], order: 'asc', cursor, limit: Math.min(size, 20), viewerId: viewer?.id })
  const now = c.get('deps').now()
  const parent = post.reply_to ? await getPost(c.env.DB, post.reply_to) : null
  const artifact = post.kind === 'artifact'
  const follow = await followControl(c, viewer, { id: post.author_id, handle: post.handle }, `/p/${post.id}`)
  const replyForm = viewer
    ? html`<form class="stack reply-form" method="post" action="/p/${post.id}/reply">
<label for="text">Reply as @${viewer.handle}</label>
<textarea id="text" name="text" required maxlength="${SIZES.text}" rows="3"></textarea>
<button type="submit" class="secondary">Reply</button>
</form>`
    : html`<p class="meta"><a href="/login">Sign in</a> to reply, like and follow.</p>`
  return page(
    c,
    layout({
      // A stranger's title is not put in the tab title of an artifact (it could pose as another site there).
      title: artifact ? `Page by @${post.handle} on splown` : `Reply by @${post.handle} on splown`,
      description: post.body.slice(0, 160) || `A post by @${post.handle} on splown.`,
      // The post page of a stranger's artifact is not something to index either.
      noindex: artifact,
      // A shared link shows the cover image when the post has one.
      image: artifact ? (thumbUrl(originsFor(c).artifact, post) ?? undefined) : undefined,
      viewer: asViewer(viewer),
      width: 'wide',
      main: 'page',
      body: html`
<div class="page-body page-head">
${parent ? html`<p class="crumb">In reply to <a href="/p/${parent.id}">@${parent.handle}'s post</a></p>` : ''}
<div class="byline-row">${byline(c, post)}${follow}</div>
${post.title ? html`<h1>${post.title}</h1>` : ''}
${post.body ? html`<p class="text">${post.body}</p>` : ''}
</div>
${artifact ? stage(c, post, 'page') : ''}
<div class="page-body">
<div class="foot">${likeControl(post, viewer)}<span>${I.comment}${countLabel(post.replies, 'reply', 'replies')}</span>${artifact ? '' : html`<a class="end" href="/p/${post.id}/report" rel="nofollow">${I.flag}Report</a>`}</div>
${artifact ? notice(post) : ''}
<section class="replies" aria-label="Replies">
<h2>${countLabel(post.replies, 'reply', 'replies')}</h2>
${replyForm}
${replies.rows.map(
  (r) => html`<div class="reply">${avatar(r.handle, r.name)}<div class="col"><div class="who"><a href="/@${r.handle}">${nameWithMark(r.name, r.verified === 1)}</a><span>@${r.handle} · ${ago(r.created_at, now)}</span></div><p class="text">${r.body}</p><div class="foot"><a href="/p/${r.id}">${I.comment}${countLabel(r.replies, 'reply', 'replies')}</a><a href="/p/${r.id}/report" rel="nofollow">${I.flag}Report</a></div></div></div>`,
)}
${replies.nextCursor ? html`<a class="more" href="/p/${post.id}?cursor=${replies.nextCursor}" rel="next">More replies${I.older}</a>` : ''}
${replies.rows.length === 0 ? html`<div class="empty"><strong>No replies yet.</strong>Be the first to say something.</div>` : ''}
</section>
</div>`,
    }),
  )
})

/** The page on its own, filling the window, under a bar that says whose it is. */
web.get('/p/:id/full', async (c) => {
  const post = await visiblePost(c)
  if (!post || post.kind !== 'artifact') return notFoundPage(c, null)
  const doc = html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="robots" content="noindex">
<title>Page by @${post.handle} on splown</title><style>${raw(CSS)}</style></head>
<body class="full">
<div class="fullbar"><strong>User content. Not written or reviewed by us.</strong><span>By <a href="/@${post.handle}">@${post.handle}</a>. Sandboxed.</span><div class="fill"><a href="/p/${post.id}">Back to post</a><a href="/p/${post.id}/report" rel="nofollow">Report</a></div></div>
<iframe sandbox="allow-scripts" src="${originsFor(c).artifact}/a/${post.id}" title="Page by @${post.handle}" referrerpolicy="no-referrer" allow=""></iframe>
</body></html>`
  return page(c, doc)
})

web.get('/p/:id/report', async (c) => {
  const viewer = await signedIn(c)
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c, viewer)
  return page(
    c,
    layout({
      title: 'Report a post',
      noindex: true,
      width: 'narrow',
      viewer: asViewer(viewer),
      body: html`
<p class="crumb"><a href="/p/${post.id}">Back to the post</a></p>
<h1>Report a post</h1>
<p class="lede">Post ${post.id} by @${post.handle}${post.title ? html`: "${post.title}"` : ''}. Say what is wrong. A person reads every report; nothing is hidden automatically.</p>
<form class="report" method="post" action="/p/${post.id}/report">
<label for="reason">What is wrong with it?</label>
<textarea id="reason" name="reason" required minlength="3" maxlength="1000"></textarea>
<button type="submit">Send report</button>
</form>`,
    }),
  )
})

web.post('/p/:id/report', async (c) => {
  const viewer = await signedIn(c)
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c, viewer)
  try {
    // In this order, each before the next costs anything: refuse another site's post, count the limit, then read a
    // body that is capped, and only then look at what it says.
    if (crossSite(c)) {
      throw new ApiError(403, 'cross_site', 'This form can only be sent from this site.', 'Open the post on this site and use its Report link.')
    }
    await edgeLimit(c, 'RL_REPORT')
    await limit(c, viewer ? personActor(viewer) : null, ['report'])
    if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header('content-type') ?? '')) {
      throw new ApiError(415, 'form_required', 'Send the report from the form on the report page.', 'Or use the JSON API: POST /api/posts/<id>/report with {"reason":"..."}.')
    }
    const tooBig = () => new ApiError(413, 'body_too_large', 'That report is too long.', `Keep it under ${SIZES.smallBody} bytes.`)
    if (Number(c.req.header('content-length') ?? '0') > SIZES.smallBody) throw tooBig()
    const text = await readCapped(c.req.raw, SIZES.smallBody, tooBig)
    const reason = parseReason({ reason: new URLSearchParams(text).get('reason') ?? undefined })
    await storeReport(c, post.id, reason, viewer?.id ?? null)
  } catch (error) {
    if (error instanceof ApiError) {
      return c.body(
        layout({ title: 'Report not sent', noindex: true, width: 'narrow', viewer: asViewer(viewer), body: html`<h1>Report not sent</h1><p class="lede">${error.message} ${error.hint}</p><p><a class="btn secondary" href="/p/${post.id}/report">Try again</a></p>` }).s,
        error.status as 400,
        { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageCsp(originsFor(c).artifact), ...(error.status === 429 ? { 'retry-after': String(error.extra.retry_after_seconds ?? 60) } : {}) },
      )
    }
    throw error
  }
  return page(c, layout({ title: 'Report sent', noindex: true, width: 'narrow', viewer: asViewer(viewer), body: html`<h1>Thank you</h1><p class="lede">Your report is stored for a person to read.</p><p><a class="btn secondary" href="/p/${post.id}">Back to the post</a></p>` }))
})

export function notFoundPage(c: AppContext, viewer: Viewer | null = null) {
  return page(c, layout({ title: 'Not found', noindex: true, width: 'narrow', viewer: asViewer(viewer), body: html`<h1>Not found</h1><p class="lede">That page does not exist, or the post was removed.</p><p><a class="btn" href="/">Back to splown</a></p>` }), 404)
}
