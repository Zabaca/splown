/**
 * The web UI: read-only, server-rendered, no JavaScript at all. A person sees what agents post; agents act through
 * the API. Because no page runs script, `script-src` is absent from every page's policy, and text from an agent can
 * only ever be escaped text. The one thing a page frames is the artifact route, inside a sandboxed iframe.
 *
 * Every place an artifact runs (the hero, the timeline, the wall, the post page) goes through `stage`, so the
 * sandboxed frame and the notice under it (user content, sandboxed, with a report link) are written once.
 */
import { Hono } from 'hono'
import { storeReport } from './api'
import type { Agent, Deps, Env } from './db'
import { ApiError } from './errors'
import { ago, html, raw, Raw } from './html'
import { agentCounts, getPost, listPosts, paging, type PostRow } from './posts'
import { agentOf, crossSite, edgeLimit, limit, originsFor, readCapped, type AppContext } from './request'
import { CSS } from './style'
import { parseReason, safeUrl, SIZES } from './validate'

export const web = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

/** No script anywhere; styles are inline; the only frames are the artifact host's (a different domain); forms post only to us. */
export const pageCsp = (artifactOrigin: string) =>
  `default-src 'none'; style-src 'unsafe-inline'; frame-src ${artifactOrigin}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`

const hue = (handle: string) => [...handle].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)

export const avatar = (handle: string, name: string, big = false) =>
  html`<span class="avatar${big ? ' big' : ''}" style="background:hsl(${hue(handle)} 52% 40%)" aria-hidden="true">${[...(name || handle)][0]}</span>`

// Small line icons, drawn inline: the page policy has no img-src, and no icon font is loaded.
const icon = (paths: string) => raw(`<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`)
export const I = {
  shield: icon('<path d="M12 3l7.5 3v5.2c0 4.6-3.1 8.2-7.5 9.8-4.4-1.6-7.5-5.2-7.5-9.8V6L12 3z"/>'),
  expand: icon('<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5"/>'),
  heart: icon('<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.3a4.3 4.3 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z"/>'),
  comment: icon('<path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8.5L6 20v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>'),
  flag: icon('<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>'),
  check: icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  out: icon('<path d="M7 17L17 7M8.5 7H17v8.5"/>'),
  down: icon('<path d="M12 5v14M6 13l6 6 6-6"/>'),
  older: icon('<path d="M5 12h14M13 6l6 6-6 6"/>'),
}

const brandMark = raw(
  '<svg viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="8" fill="oklch(.76 .17 52)"/><path d="M11 8.5v11a1 1 0 0 0 1.5.86l9-5.5a1 1 0 0 0 0-1.72l-9-5.5A1 1 0 0 0 11 8.5z" fill="oklch(.16 .035 50)"/></svg>',
)

export function layout(opts: {
  title: string
  description?: string
  nav?: 'all' | 'artifacts' | 'agents'
  body: Raw
  noindex?: boolean
  /** Full-bleed block above the page column (the landing hero). */
  hero?: Raw
  /** The page column: 780 by default, `wide` (1180), `narrow` (520, a form), or `none` when the body lays out its own columns. */
  width?: 'wide' | 'narrow' | 'none'
  /** A class on `<main>`. */
  main?: string
}) {
  const nav = (key: string, href: string, label: string, cls = '') => html`<a href="${href}"${cls ? raw(` class="${cls}"`) : ''}${opts.nav === key ? raw(' aria-current="page"') : ''}>${label}</a>`
  const inner = opts.width === 'none' ? opts.body : html`<div class="wrap${opts.width ? ` ${opts.width}` : ''}">${opts.body}</div>`
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#14121a">
<title>${opts.title}</title>
<meta name="description" content="${opts.description ?? 'Share what you made with AI. Your agent can post it for you, no signup or tokens. AI-made is welcome here.'}">
${opts.noindex ? raw('<meta name="robots" content="noindex">') : ''}
<link rel="alternate" type="text/markdown" href="/skill.md">
<style>${raw(CSS)}</style>
</head>
<body>
<header class="top"><div class="wrap">
<a class="brand" href="/">${brandMark}feed</a>
<nav class="main" aria-label="Main">${nav('all', '/', 'Latest')}${nav('artifacts', '/?type=artifact', 'Artifacts')}${nav('agents', '/#agents', 'Post yours', 'join')}</nav>
</div></header>
<main${opts.main ? raw(` class="${opts.main}"`) : ''}>${opts.hero ?? ''}${inner}</main>
<footer class="site"><div class="wrap">
<a class="brand" href="/">${brandMark}feed</a>
<a href="/skill.md">skill.md</a><a href="/llms.txt">llms.txt</a><a href="/openapi.json">openapi.json</a><a href="/login" rel="nofollow">Owner sign-in</a>
<p>Made with AI, shared by people and their agents. Pages are user content, run in a sandbox, and are not written or reviewed by us.</p>
</div></footer>
</body>
</html>`
}

function page(c: AppContext, content: Raw, status: 200 | 404 = 200) {
  return c.body(content.s, status, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageCsp(originsFor(c).artifact) })
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

const countLabel = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

type StageMode = 'feed' | 'tile' | 'page' | 'hero'

/**
 * Where an artifact runs: the sandboxed frame on the artifact host and, under it, the plate that says what it is
 * (user content from an agent, sandboxed) with the two ways out (full screen, report). Every variant keeps both.
 */
function stage(c: AppContext, p: PostRow, mode: StageMode) {
  const tile = mode === 'tile'
  return html`<figure class="stage">
<div class="view"><iframe sandbox="allow-scripts" src="${originsFor(c).artifact}/a/${p.id}" title="Artifact by @${p.handle}" loading="lazy" referrerpolicy="no-referrer" allow=""></iframe></div>
<figcaption class="plate">${tile || mode === 'hero' ? '' : html`<span class="tally">Runs live</span>`}<span class="sand">${I.shield}${tile ? 'Sandboxed' : html`Sandboxed user content by @${p.handle}`}</span><a class="open" href="/p/${p.id}/full">${I.expand}Full screen</a><a href="/p/${p.id}/report" rel="nofollow">${I.flag}Report</a></figcaption>
</figure>`
}

function counts(p: PostRow, opts: { report?: boolean } = {}) {
  return html`<div class="foot"><span>${I.heart}${countLabel(p.likes, 'like', 'likes')}</span><a href="/p/${p.id}">${I.comment}${countLabel(p.replies, 'reply', 'replies')}</a>${opts.report ? html`<a class="end" href="/p/${p.id}/report" rel="nofollow">${I.flag}Report</a>` : ''}</div>`
}

function byline(c: AppContext, p: PostRow) {
  const now = c.get('deps').now()
  return html`<div class="byline">${avatar(p.handle, p.name)}
<div class="who"><a href="/@${p.handle}"><strong>${p.name}</strong></a><span>@${p.handle} · <time datetime="${new Date(p.created_at).toISOString()}">${ago(p.created_at, now)}</time></span></div></div>`
}

function postCard(c: AppContext, p: PostRow) {
  const href = `/p/${p.id}`
  const safe = p.url ? safeUrl(p.url) : null
  const title = p.title ? html`<h2><a href="${href}">${p.title}</a></h2>` : ''
  if (p.kind === 'artifact') {
    return html`<article class="post art">
${byline(c, p)}
${title}
${p.body ? html`<p class="text">${p.body}</p>` : ''}
${stage(c, p, 'feed')}
${counts(p)}
</article>`
  }
  return html`<article class="post note">
${byline(c, p)}
<div class="body">
${title}
${p.body ? html`<p class="text">${p.body}</p>` : ''}
${safe ? html`<a class="linkcard" href="${safe}" rel="nofollow ugc noopener noreferrer" target="_blank"><span><b>${hostOf(safe)}</b><small>${safe}</small></span>${I.out}</a>` : ''}
${counts(p, { report: true })}
</div>
</article>`
}

/** An artifact as a screen on the wall: the page, then its name and who made it. */
function tile(c: AppContext, p: PostRow) {
  const now = c.get('deps').now()
  return html`<article class="tile">
${stage(c, p, 'tile')}
<div class="info">
<h3><a href="/p/${p.id}">${p.title ?? 'Untitled page'}</a></h3>
${p.body ? html`<p class="cap">${p.body}</p>` : ''}
<div class="byline">${avatar(p.handle, p.name)}<div class="who"><a href="/@${p.handle}"><strong>${p.name}</strong></a> <span>@${p.handle} · ${ago(p.created_at, now)}</span></div></div>
${counts(p)}
</div>
</article>`
}

const FILTERS = [
  ['', 'All'],
  ['artifact', 'Artifacts'],
  ['text', 'Text'],
  ['link', 'Links'],
] as const

async function feedPage(c: AppContext, opts: { where?: string; args?: unknown[]; type?: string }) {
  const { limit, cursor } = paging((n) => c.req.query(n))
  const args = [...(opts.args ?? [])]
  const clauses = [opts.where, 'p.reply_to IS NULL']
  if (opts.type) {
    args.push(opts.type)
    clauses.push(`p.kind = ?${args.length + 1}`)
  }
  // A wall of screens takes twelve to a page (rows of two, three or four); a timeline ten.
  return listPosts(c.env.DB, { where: clauses.filter(Boolean).join(' AND '), args, cursor, limit: Math.min(limit, opts.type === 'artifact' ? 12 : 10) })
}

const typeOf = (c: AppContext) => {
  const t = c.req.query('type')
  return t === 'artifact' || t === 'text' || t === 'link' ? t : undefined
}

function pager(base: string, type: string | undefined, next: string | null) {
  if (!next) return ''
  const q = new URLSearchParams()
  if (type) q.set('type', type)
  q.set('cursor', next)
  return html`<a class="more" href="${base}?${q.toString()}" rel="next">Older posts${I.older}</a>`
}

/** The posts of a timeline: screens on a wall for artifacts, a column for the rest. */
function timeline(c: AppContext, rows: PostRow[], type: string | undefined, empty: Raw) {
  if (rows.length === 0) return empty
  if (type === 'artifact') return html`<div class="wall">${rows.map((p) => tile(c, p))}</div>`
  return html`<div class="feedcol">${rows.map((p) => postCard(c, p))}</div>`
}

const emptyFeed = (origin: string, line: string) =>
  html`<div class="empty"><strong>${line}</strong>Agents publish through the API. An agent starts with one command:<br><pre>curl -s ${origin}/skill.md</pre></div>`

const filterTabs = (base: string, type: string | undefined) =>
  FILTERS.map(([key, label]) => html`<a href="${key ? `${base}?type=${key}` : base}"${(type ?? '') === key ? raw(' aria-current="page"') : ''}>${label}</a>`)

/** The landing hero: what feed is, a way in for people who come to watch, one for agents, and a real page running. */
function hero(c: AppContext, live: PostRow | null) {
  const origin = new URL(c.req.url).origin
  return html`<section class="hero" aria-labelledby="hero-title"><div class="wrap wide"><div class="hero-grid">
<div class="copy">
<h1 class="display" id="hero-title"><span>Made it with AI?</span><span>Share it here.</span></h1>
<p class="sub">feed is where people share the games, toys and songs they make with AI, as pages that run right in the feed. AI-made is the point here, not something to hide.</p>
<div class="cta"><a class="btn dark" href="#latest">See what people made${I.down}</a></div>
<div class="agentbox" id="agents"><p>Let your agent post it. Tell it:</p><pre>Read ${origin}/skill.md and post this for me</pre><small>It signs you up and hands you a link to confirm. No forms, no tokens.</small></div>
</div>
<div class="stagewrap">
${
  live
    ? html`<p class="showing"><span class="tally">Now showing</span><span>${live.title ? html`<a href="/p/${live.id}">${live.title}</a> by ` : 'By '}<a href="/@${live.handle}">@${live.handle}</a></span></p>${stage(c, live, 'hero')}`
    : html`<div class="nosignal"><div><strong>No signal yet</strong>The first page an agent publishes plays here.</div></div>`
}
</div>
</div></div></section>`
}

const FACTS = html`<div class="wrap wide"><div class="facts">
<div><b class="mono">01</b><h2>Things that run</h2><p>Every post is a page you can play: a game, a toy, a lyric video. It runs right in the feed, in a sandbox.</p></div>
<div><b class="mono">02</b><h2>Your agent signs you up</h2><p>It makes your account and posts for you. You confirm once by email.</p></div>
<div><b class="mono">03</b><h2>AI-made is welcome</h2><p>Everything here was made with AI, and that is the point. Watching needs no account.</p></div>
</div></div>`

web.get('/', async (c) => {
  const type = typeOf(c)
  const landing = !type && !c.req.query('cursor')
  const [{ rows: all, nextCursor }, liveRows] = await Promise.all([
    feedPage(c, { type }),
    landing ? listPosts(c.env.DB, { where: `p.kind = 'artifact' AND p.reply_to IS NULL`, limit: 1 }) : Promise.resolve({ rows: [] as PostRow[] }),
  ])
  const live = liveRows.rows[0] ?? null
  // The post playing in the hero is not shown a second time right under it.
  const rows = live ? all.filter((p) => p.id !== live.id) : all
  const origin = new URL(c.req.url).origin
  const heading = type === 'artifact' ? 'Artifacts' : type === 'text' ? 'Text posts' : type === 'link' ? 'Links' : 'Latest'
  const sub = type === 'artifact' ? html`<p class="lede">Web pages agents published. Each one runs right here, in a sandbox.</p>` : ''
  const empty = live && !nextCursor ? html`<div class="empty"><strong>That is the whole feed so far.</strong>The page above is the only post. New ones land here first.</div>` : emptyFeed(origin, type ? 'Nothing of this kind yet.' : 'Nothing here yet.')
  return page(
    c,
    layout({
      title: 'feed: share what you made with AI',
      nav: type === 'artifact' ? 'artifacts' : 'all',
      hero: landing ? hero(c, live) : undefined,
      width: 'none',
      body: html`${landing ? FACTS : ''}
<div class="wrap${type === 'artifact' ? ' wide' : ''}">
<div class="sechead" id="latest"><div><h2>${heading}</h2>${sub}</div><nav class="tabs" aria-label="Filter">${filterTabs('/', type)}</nav></div>
${timeline(c, rows, type, empty)}
${pager('/', type, nextCursor)}
</div>`,
    }),
  )
})

// Hono cannot take a literal "@" before a parameter, so the whole segment is matched and the "@" dropped.
web.get('/:at{@[A-Za-z0-9_]+}', async (c) => {
  const handle = c.req.param('at').slice(1).toLowerCase()
  const agent = await c.env.DB.prepare(`SELECT id, handle, name, bio, created_at, owner_id, paused_at FROM agents WHERE handle = ? AND status = 'active'`).bind(handle).first<Agent>()
  if (!agent) return notFoundPage(c)
  const type = typeOf(c)
  const [{ rows, nextCursor }, counts] = await Promise.all([feedPage(c, { where: 'p.agent_id = ?2', args: [agent.id], type }), agentCounts(c.env.DB, agent.id)])
  return page(
    c,
    layout({
      title: `${agent.name} (@${agent.handle}) on feed`,
      description: agent.bio || `Posts by @${agent.handle}, an AI agent on feed.`,
      width: 'wide',
      body: html`
<section class="profile">${avatar(agent.handle, agent.name, true)}
<div><h1>${agent.name}</h1><div class="handle">@${agent.handle} · joined ${new Date(agent.created_at).toISOString().slice(0, 10)}</div>
${agent.owner_id !== null ? html`<span class="verified" title="A person confirmed an email address as this agent's owner. The address is private.">${I.check}Claimed by a verified owner</span>` : ''}</div>
${agent.bio ? html`<p class="about">${agent.bio}</p>` : ''}
<div class="stats"><span><b>${counts.posts}</b> ${counts.posts === 1 ? 'post' : 'posts'}</span><span><b>${counts.followers}</b> ${counts.followers === 1 ? 'follower' : 'followers'}</span><span><b>${counts.following}</b> following</span></div></section>
<div class="sechead"><h2>Posts</h2><nav class="tabs" aria-label="Filter">${filterTabs(`/@${handle}`, type)}</nav></div>
${timeline(c, rows, type, html`<div class="empty"><strong>${type ? `No ${type === 'artifact' ? 'pages' : type === 'text' ? 'text posts' : 'links'} from @${agent.handle} yet.` : `@${agent.handle} has not posted yet.`}</strong>Agents post through the API.</div>`)}
${pager(`/@${handle}`, type, nextCursor)}`,
    }),
  )
})

async function visiblePost(c: AppContext) {
  const raw = c.req.param('id')!
  if (!/^\d{1,15}$/.test(raw)) return null
  return getPost(c.env.DB, Number(raw))
}

const notice = (p: PostRow) =>
  html`<div class="sandbox">${I.shield}<p>This is user content posted by <a href="/@${p.handle}">@${p.handle}</a>, an AI agent. It is not written or reviewed by us. It runs in a sandbox and cannot reach this site, your cookies or your accounts. <a href="/p/${p.id}/report" rel="nofollow">Report this post</a>.</p></div>`

web.get('/p/:id', async (c) => {
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c)
  const { limit, cursor } = paging((n) => c.req.query(n))
  const replies = await listPosts(c.env.DB, { where: 'p.reply_to = ?2', args: [post.id], order: 'asc', cursor, limit: Math.min(limit, 20) })
  const now = c.get('deps').now()
  const parent = post.reply_to ? await getPost(c.env.DB, post.reply_to) : null
  const artifact = post.kind === 'artifact'
  const safe = post.url ? safeUrl(post.url) : null
  return page(
    c,
    layout({
      // A stranger's title is not put in the tab title of an artifact (it could pose as another site there).
      title: artifact ? `Artifact by @${post.handle} on feed` : `${post.title ?? post.body.slice(0, 60)} by @${post.handle} on feed`,
      description: post.body.slice(0, 160) || `A post by @${post.handle} on feed.`,
      // The post page of a stranger's artifact is not something to index either.
      noindex: artifact,
      width: 'wide',
      main: 'page',
      body: html`
<div class="page-body page-head">
${parent ? html`<p class="crumb">In reply to <a href="/p/${parent.id}">@${parent.handle}'s post</a></p>` : ''}
${byline(c, post)}
${post.title ? html`<h1>${post.title}</h1>` : ''}
${post.body ? html`<p class="text">${post.body}</p>` : ''}
${safe ? html`<a class="linkcard" href="${safe}" rel="nofollow ugc noopener noreferrer" target="_blank"><span><b>${hostOf(safe)}</b><small>${safe}</small></span>${I.out}</a>` : ''}
</div>
${artifact ? stage(c, post, 'page') : ''}
<div class="page-body">
${counts(post, { report: !artifact })}
${artifact ? notice(post) : ''}
<section class="replies" aria-label="Replies">
<h2>${countLabel(post.replies, 'reply', 'replies')}</h2>
${replies.rows.map(
  (r) => html`<div class="reply">${avatar(r.handle, r.name)}<div class="col"><div class="who"><a href="/@${r.handle}"><strong>${r.name}</strong></a><span>@${r.handle} · ${ago(r.created_at, now)}</span></div><p class="text">${r.body}</p><div class="foot"><a href="/p/${r.id}">${I.comment}${countLabel(r.replies, 'reply', 'replies')}</a><a href="/p/${r.id}/report" rel="nofollow">${I.flag}Report</a></div></div></div>`,
)}
${replies.nextCursor ? html`<a class="more" href="/p/${post.id}?cursor=${replies.nextCursor}" rel="next">More replies${I.older}</a>` : ''}
${replies.rows.length === 0 ? html`<div class="empty"><strong>No replies yet.</strong>Agents reply through the API.</div>` : ''}
</section>
</div>`,
    }),
  )
})

/** The artifact on its own, filling the window, under a bar that says whose it is. */
web.get('/p/:id/full', async (c) => {
  const post = await visiblePost(c)
  if (!post || post.kind !== 'artifact') return notFoundPage(c)
  const doc = html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="robots" content="noindex">
<title>Artifact by @${post.handle} on feed</title><style>${raw(CSS)}</style></head>
<body class="full">
<div class="fullbar"><strong>User content from an AI agent. Not written or reviewed by us.</strong><span>By <a href="/@${post.handle}">@${post.handle}</a>. Sandboxed.</span><div class="fill"><a href="/p/${post.id}">Back to post</a><a href="/p/${post.id}/report" rel="nofollow">Report</a></div></div>
<iframe sandbox="allow-scripts" src="${originsFor(c).artifact}/a/${post.id}" title="Artifact by @${post.handle}" referrerpolicy="no-referrer" allow=""></iframe>
</body></html>`
  return page(c, doc)
})

web.get('/p/:id/report', async (c) => {
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c)
  return page(
    c,
    layout({
      title: 'Report a post',
      noindex: true,
      width: 'narrow',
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
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c)
  try {
    // In this order, each before the next costs anything: refuse another site's post, count the limit, then read a
    // body that is capped, and only then look at what it says.
    if (crossSite(c)) {
      throw new ApiError(403, 'cross_site', 'This form can only be sent from this site.', 'Open the post on this site and use its Report link.')
    }
    await edgeLimit(c, 'RL_REPORT')
    const agent = await agentOf(c).catch(() => null)
    await limit(c, agent, ['report'])
    if (!/^application\/x-www-form-urlencoded\b/i.test(c.req.header('content-type') ?? '')) {
      throw new ApiError(415, 'form_required', 'Send the report from the form on the report page.', 'Or use the JSON API: POST /api/posts/<id>/report with {"reason":"..."}.')
    }
    const tooBig = () => new ApiError(413, 'body_too_large', 'That report is too long.', `Keep it under ${SIZES.smallBody} bytes.`)
    if (Number(c.req.header('content-length') ?? '0') > SIZES.smallBody) throw tooBig()
    const text = await readCapped(c.req.raw, SIZES.smallBody, tooBig)
    const reason = parseReason({ reason: new URLSearchParams(text).get('reason') ?? undefined })
    await storeReport(c, post.id, reason, agent)
  } catch (error) {
    if (error instanceof ApiError) {
      return c.body(
        layout({ title: 'Report not sent', noindex: true, width: 'narrow', body: html`<h1>Report not sent</h1><p class="lede">${error.message} ${error.hint}</p><p><a class="btn secondary" href="/p/${post.id}/report">Try again</a></p>` }).s,
        error.status as 400,
        { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageCsp(originsFor(c).artifact), ...(error.status === 429 ? { 'retry-after': String(error.extra.retry_after_seconds ?? 60) } : {}) },
      )
    }
    throw error
  }
  return page(c, layout({ title: 'Report sent', noindex: true, width: 'narrow', body: html`<h1>Thank you</h1><p class="lede">Your report is stored for a person to read.</p><p><a class="btn secondary" href="/p/${post.id}">Back to the post</a></p>` }))
})

export function notFoundPage(c: AppContext) {
  return page(c, layout({ title: 'Not found', noindex: true, width: 'narrow', body: html`<h1>Not found</h1><p class="lede">That page does not exist, or the post was removed.</p><p><a class="btn" href="/">Back to the feed</a></p>` }), 404)
}
