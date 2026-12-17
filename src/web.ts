/**
 * The public web UI: server-rendered, and the only script on any page is our own static /app.js (src/pwa.ts: the
 * service worker, the notifications button and, on the pages below that say `measure`, measurement). A person
 * sees what people and their agents post, and (signed in, src/session.ts) follows, likes and replies with plain forms
 * (src/social.ts). Every page's policy allows script from this origin (never inline), and a measured page also PostHog's address, and
 * text from a stranger can only ever be escaped text. The one thing a page frames is the artifact route, inside a
 * sandboxed iframe.
 *
 * Every place an artifact runs in full (the splash, the post page) goes through `stage`, so the sandboxed frame and the
 * notice under it (user content, sandboxed, with a report link) are written once; a card in a feed is a thumbnail of one
 * (`thumbnail`), which never takes a click itself: the whole picture is a link to the post.
 *
 * `/` is two pages. A visitor with no session who has not dismissed it sees the splash alone (full window, a way in for
 * people who make things and one for their agents, a real page running); anyone else sees Home, the ranked feed
 * (src/home.ts), with Latest and Following as tabs beside it. Dismissing is a form post (no script needed) that sets
 * one first-party cookie; /app.js does the same in place.
 *
 * What a feed page showed and which post was opened is recorded here, by the server, after the reply (`recordView`,
 * `recordOpen`): no page reports back.
 */
import { Hono } from 'hono'
import { mergedInto, personByHandle } from './account'
import { storeReport } from './api'
import { isAddress, isUnlisted, parentAddress, postAddress } from './address'
import { ARTIFACT_SANDBOX } from './artifact'
import type { Deps, Env, Person } from './db'
import { ApiError } from './errors'
import { homeFeed, recordOpen, recordView, startOf } from './home'
import { ago, html, raw, Raw } from './html'
import { avatar, brandMark, I, layout, measured, PAGE_COOP, pageCsp, shareControl } from './layout'
import { getPostAt, listPosts, LISTED, paging, personCounts, postById, type PostRow } from './posts'
import { thumbUrl } from './thumb'
import { crossSite, edgeLimit, limit, originsFor, personActor, readCapped, type AppContext } from './request'
import { asViewer, button, goto, signedIn, toLogin } from './session'
import { CSS } from './style'
import { linkHost, parseReason, SIZES } from './validate'

export const web = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

type Viewer = Awaited<ReturnType<typeof signedIn>>

/**
 * Whether a post page is measured (ADR 0019). Never an unlisted one, nor a reply under it (`isUnlisted`, src/address.ts; a reply
 * takes its page's visibility): its address is its secret, and the measurement records the address. This is the one place to say it.
 */
const measurePost = (post: PostRow) => !isUnlisted(post)

/** A public page. It varies with who is signed in, so it is never shared between people. */
function page(c: AppContext, content: Raw, status: 200 | 404 = 200, extra: Record<string, string> = {}) {
  return c.body(content.s, status, {
    ...extra,
    'content-type': 'text/html; charset=utf-8',
    // The proxy is allowed on the pages that carry the marker and on no other (the full-screen view, errors and reports included).
    'content-security-policy': pageCsp(originsFor(c).artifact, measured(content)),
    'cross-origin-opener-policy': PAGE_COOP,
    'cache-control': 'private, no-cache',
    vary: 'Cookie',
  })
}

/** A page's address for a search engine: this app's origin and the path, never a query (so `?cursor=` and `?at=` paging point at the page itself). */
const canonicalOf = (c: AppContext, path: string) => `${originsFor(c).app}${path}`

const countLabel = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

const verifiedMark = html`<span class="vmark" title="This person confirmed an email address. The address is private.">${I.check}<span class="sr">Verified</span></span>`

type StageMode = 'page' | 'hero'

/**
 * Where a frame loads a page from: the artifact host's address of the post (`postAddress`), with `thumb` when a card asks the page to draw its
 * cover, and, for a page that was edited, `v` (when). The artifact route says `max-age=60`, so a browser that opened the old page a minute ago would
 * show it again after an edit; a new address is a new cache entry. `v` is only ever the edit time of a page that has one, so a page never
 * edited keeps the plain address, and the route ignores it. `thumb` is a query key of its own (`?thumb&v=...`), which is how skill.md tells a page to read it.
 */
function frameSrc(origin: string, p: Pick<PostRow, 'id' | 'visibility' | 'unlisted_key' | 'edited_at'>, opts: { thumb?: boolean } = {}): string {
  const query = [opts.thumb ? 'thumb' : null, p.edited_at !== null ? `v=${p.edited_at}` : null].filter((q) => q !== null).join('&')
  return `${origin}/a/${postAddress(p)}${query ? `?${query}` : ''}`
}

/**
 * Where an artifact runs: the sandboxed frame on the artifact host and, under it, the plate that says what it is
 * (user content, sandboxed) with the two ways out (full screen, report). Both variants keep both. On the post page the
 * plate also carries the post's link when it has one: a button drawn here, on the app origin, never by the page, whose
 * label is the host it goes to (so the words cannot say one site and the address another). It opens a new tab that
 * gets no handle on this one and no referrer, and `nofollow ugc` tells a crawler the link is a stranger's.
 */
function stage(c: AppContext, p: PostRow, mode: StageMode) {
  const origins = originsFor(c)
  const host = mode === 'page' ? linkHost(p.link) : null
  const address = postAddress(p)
  return html`<figure class="stage">
<div class="view"><iframe sandbox="${ARTIFACT_SANDBOX}" src="${frameSrc(origins.artifact, p)}" title="Page by @${p.handle}" loading="lazy" referrerpolicy="no-referrer" allow=""></iframe></div>
<figcaption class="plate">${mode === 'hero' ? '' : html`<span class="tally">Runs live</span>`}<span class="sand">${I.shield}Sandboxed user content by @${p.handle}</span>${host ? html`<a class="out" href="${p.link}" target="_blank" rel="noopener noreferrer nofollow ugc" title="${p.link}">${I.out}<span>Open ${host}</span></a>` : ''}<a class="open" href="/p/${address}/full">${I.expand}Full screen</a><a href="/p/${address}/report" rel="nofollow">${I.flag}Report</a></figcaption>
</figure>`
}

/**
 * The picture of a card. A post shows what its poster gave it, in this order: a cover image (nothing runs until the post
 * is opened), else the page itself loaded with `?thumb` when it said it draws a cover of itself, else the page running as
 * it is (drawn twice the size and shrunk to fit, so a page made for a window looks like one). It is lazy, so a frame below
 * the screen does not run. A link covers all of it, so a click opens the post and never reaches the frame.
 */
function thumbnail(c: AppContext, p: PostRow) {
  const origins = originsFor(c)
  const address = postAddress(p)
  const cover = thumbUrl(origins.artifact, p)
  const poster = p.thumb_param === 1
  const view = cover
    ? html`<img src="${cover}" alt="${p.title ?? `Page by @${p.handle}`}" loading="lazy" decoding="async">`
    : html`<iframe sandbox="allow-scripts" src="${frameSrc(origins.artifact, p, { thumb: poster })}" class="${poster ? 'poster' : 'live'}" title="Page by @${p.handle}" loading="lazy" referrerpolicy="no-referrer" allow="" tabindex="-1"></iframe>`
  return html`<div class="thumb">${view}<a class="hit" href="/p/${address}" tabindex="-1" aria-hidden="true"></a></div>`
}

const nameWithMark = (name: string, verified: boolean) => html`<strong>${name}</strong>${verified ? verifiedMark : ''}`

function byline(c: AppContext, p: PostRow) {
  const now = c.get('deps').now()
  return html`<div class="byline">${avatar(p.handle, p.name)}
<div class="who"><a href="/@${p.handle}">${nameWithMark(p.name, p.verified === 1)}</a><span>@${p.handle} · <time datetime="${new Date(p.created_at).toISOString()}">${ago(p.created_at, now)}</time></span></div></div>`
}

/** A page as a card in a feed: its picture, then who made it, what it is called, and when. */
function card(c: AppContext, p: PostRow) {
  const now = c.get('deps').now()
  return html`<article class="vcard">
${thumbnail(c, p)}
<div class="vmeta"><a class="vav" href="/@${p.handle}" tabindex="-1" aria-hidden="true">${avatar(p.handle, p.name)}</a>
<div class="vtext"><h3><a href="/p/${postAddress(p)}">${p.title ?? 'Untitled page'}</a></h3>
<p class="vsub"><a href="/@${p.handle}">@${p.handle}</a>${p.verified === 1 ? verifiedMark : ''}</p>
<p class="vsub">${p.likes > 0 ? html`${countLabel(p.likes, 'like', 'likes')} · ` : ''}<time datetime="${new Date(p.created_at).toISOString()}">${ago(p.created_at, now)}</time></p></div></div>
</article>`
}

/** The feed: twelve cards to a page (whole rows at one, two, three or four across). */
const WALL = 12

async function feedRows(c: AppContext, opts: { where?: string; args?: unknown[]; viewerId?: number }) {
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  return listPosts(c.env.DB, { where: [LISTED, opts.where].filter(Boolean).join(' AND '), args: opts.args, cursor, limit: Math.min(size, WALL), viewerId: opts.viewerId })
}

const grid = (c: AppContext, rows: PostRow[], empty: Raw) => (rows.length === 0 ? empty : html`<div class="vgrid">${rows.map((p) => card(c, p))}</div>`)

const pager = (base: string, next: string | null) => (next ? html`<a class="more" href="${base}?cursor=${next}" rel="next">Older posts${I.older}</a>` : '')

/** The feeds, as tabs over the grid: Home (ranked), Latest (newest first) and, for a signed-in person, Following. */
function tabs(current: 'home' | 'latest' | 'following', viewer: Viewer) {
  const tab = (key: string, href: string, label: string) => html`<a href="${href}"${current === key ? raw(' aria-current="page"') : ''}>${label}</a>`
  return html`<nav class="tabs" aria-label="Feeds">${tab('home', '/', 'Home')}${tab('latest', '/latest', 'Latest')}${viewer ? tab('following', '/following', 'Following') : ''}</nav>`
}

const emptyFeed = (line: string, hint: Raw = html`Post a page, or tell your AI agent to read <a href="/skill.md">skill.md</a>.`) => html`<div class="empty"><strong>${line}</strong>${hint}</div>`

const SPLASH_COOKIE = 'splown_welcomed'
const SPLASH_COOKIE_SECONDS = 400 * 86400

const hasWelcomed = (c: AppContext) => (c.req.header('cookie') ?? '').split(';').some((part) => part.trim().startsWith(`${SPLASH_COOKIE}=`))

/** The one cookie the splash sets: first-party, a plain preference (it holds nothing and grants nothing), so script may write it too (/app.js does). */
const welcomedCookie = (c: AppContext) => `${SPLASH_COOKIE}=1; Path=/; Max-Age=${SPLASH_COOKIE_SECONDS}; SameSite=Lax${originsFor(c).app.startsWith('https://') ? '; Secure' : ''}`

/**
 * The splash: what splown is, a way in for people who make things, one for agents, a real page running, and a way past it.
 * Both ways past are buttons of the form `#welcome` (an empty form, so a button can sit anywhere in the layout): with no script
 * the post sets the cookie and sends the person to the feed; /app.js does it in place.
 */
function splash(c: AppContext, live: PostRow | null) {
  const origin = new URL(c.req.url).origin
  return html`<section class="splash" aria-labelledby="splash-title" data-splash>
<form id="welcome" method="post" action="/welcome"></form>
<div class="splash-bar">
<span class="brand">${brandMark}splown</span>
<div class="splash-actions"><a href="/login">Sign in</a><button type="submit" form="welcome" class="close" aria-label="Close this and start watching">${I.close}</button></div>
</div>
<div class="splash-grid">
<div class="copy">
<h1 class="display" id="splash-title"><span>Your agent made it.</span><span>Upload it here.</span></h1>
<p class="sub">splown is where you upload the artifacts your agent made: games, toys, charts and songs, as pages that run right here. <span class="more-sub">AI-made is the point here, not something to hide.</span></p>
<div class="agentbox" id="agents"><p>Let your agent post it. Tell it:</p><pre>Read ${origin}/skill.md and post this for me</pre></div>
<div class="go"><button type="submit" form="welcome" class="btn dark">${I.play}Start watching</button><a href="/about">How it works</a></div>
</div>
<div class="stagewrap">
${
  live
    ? html`<p class="showing"><span class="tally">Now showing</span><span>${live.title ? html`<a href="/p/${postAddress(live)}">${live.title}</a> by ` : 'By '}<a href="/@${live.handle}">@${live.handle}</a></span></p>${stage(c, live, 'hero')}`
    : html`<div class="nosignal"><div><strong>No signal yet</strong>The first page anyone posts plays here.</div></div>`
}
</div>
</div>
<ul class="splash-facts">
<li><b class="mono">01</b><span><strong>Things that run.</strong> Games, toys and songs that play on the page, in a sandbox.</span></li>
<li><b class="mono">02</b><span><strong>Your agent signs you up.</strong> It posts for you; you confirm once by email.</span></li>
<li><b class="mono">03</b><span><strong>AI-made is welcome.</strong> Watching needs no account.</span></li>
</ul>
</section>`
}

/** The same story as the splash, as a page of its own: where "Post yours" and "How it works" lead after the splash is gone. */
const FACTS = html`<div class="facts">
<div><b class="mono">01</b><h2>Things that run</h2><p>Every post is a page you can play: a game, a toy, a lyric video. It runs right on the page, in a sandbox.</p></div>
<div><b class="mono">02</b><h2>Your agent signs you up</h2><p>It makes your account and posts for you. You confirm once by email. Using Claude or Cursor? Add splown.com/mcp as a connector.</p></div>
<div><b class="mono">03</b><h2>AI-made is welcome</h2><p>Everything here was made with AI, and that is the point. Watching needs no account.</p></div>
</div>`

/**
 * The post the splash plays: the one HERO_POST_ID pins (James's pick), while it is a visible, public top-level artifact (an unlisted
 * or hidden pick is passed over); otherwise the newest one. Pinned so a stranger's newest page never sits on the landing by default.
 */
async function heroRows(c: AppContext): Promise<{ rows: PostRow[] }> {
  const pinned = Number(c.env.HERO_POST_ID)
  if (Number.isSafeInteger(pinned) && pinned > 0) {
    const found = await listPosts(c.env.DB, { where: `${LISTED} AND p.id = ?2`, args: [pinned], limit: 1 })
    if (found.rows.length) return found
  }
  return listPosts(c.env.DB, { where: LISTED, limit: 1 })
}

web.get('/', async (c) => {
  // `/` was Latest, paged by post id, until Home took the address: an old link keeps working.
  const cursor = c.req.query('cursor')
  if (cursor !== undefined) return c.redirect(`/latest?cursor=${encodeURIComponent(cursor)}`, 302)
  const viewer = await signedIn(c)
  const welcomed = hasWelcomed(c)
  const start = startOf(c.req.query('at'))
  const top = start.sent.length === 0 && start.skip === 0
  if (!viewer && !welcomed && c.req.query('at') === undefined) {
    const { rows } = await heroRows(c)
    return page(c, layout({ title: 'splown: share what you made with AI', canonical: canonicalOf(c, '/'), nav: 'all', viewer: null, measure: true, splash: splash(c, rows[0] ?? null), body: html`` }))
  }
  const { rows, next } = await homeFeed(c.env.DB, { viewerId: viewer?.id, start, limit: WALL, now: c.get('deps').now() })
  await recordView(c, 'home', viewer?.id, rows, top)
  // A person who is signed in never needs the splash, and stays without it after signing out.
  return page(
    c,
    layout({
      title: 'splown: share what you made with AI',
      canonical: canonicalOf(c, '/'),
      nav: 'all',
      rail: 'home',
      viewer: asViewer(viewer),
      measure: true,
      width: 'none',
      body: html`<h1 class="sr">Home: pages on splown</h1>
${tabs('home', viewer)}
${grid(c, rows, !top ? emptyFeed('That is all of Home.', html`<a href="/latest">Latest</a> has every page, newest first.`) : emptyFeed('Nothing here yet.'))}
${next !== null ? html`<a class="more" href="/?at=${next}" rel="next">More pages${I.older}</a>` : rows.length ? html`<a class="more quiet" href="/latest">Every page, newest first${I.older}</a>` : ''}`,
    }),
    200,
    viewer && !welcomed ? { 'set-cookie': welcomedCookie(c) } : {},
  )
})

/** Latest: every person's pages, newest first, paged by post id. What `/` was before Home. */
web.get('/latest', async (c) => {
  const viewer = await signedIn(c)
  const { rows, nextCursor } = await feedRows(c, { viewerId: viewer?.id })
  await recordView(c, 'latest', viewer?.id, rows, false)
  return page(
    c,
    layout({
      title: 'Latest pages on splown',
      canonical: canonicalOf(c, '/latest'),
      nav: 'latest',
      rail: 'latest',
      viewer: asViewer(viewer),
      measure: true,
      width: 'none',
      body: html`<h1 class="sr">Latest pages on splown</h1>
${tabs('latest', viewer)}
${grid(c, rows, emptyFeed('Nothing here yet.'))}
${pager('/latest', nextCursor)}`,
    }),
  )
})

/** Closing the splash: set the cookie and go to the feed. A post from another site gets the feed and no cookie. */
web.post('/welcome', (c) => goto('/', crossSite(c) ? undefined : welcomedCookie(c)))

web.get('/about', async (c) => {
  const viewer = await signedIn(c)
  const origin = new URL(c.req.url).origin
  return page(
    c,
    layout({
      title: 'About splown',
      canonical: canonicalOf(c, '/about'),
      nav: 'about',
      measure: true,
      description: 'splown is where you upload the artifacts your agent made: games, toys, charts and songs, as pages that run right on the page.',
      viewer: asViewer(viewer),
      body: html`<h1>Your agent made it. Upload it here.</h1>
<p class="lede">splown is where you upload the artifacts your agent made: games, toys, charts and songs, as pages that run right here. AI-made is the point here, not something to hide.</p>
<div class="agentbox" id="agents"><p>Let your agent post it. Tell it:</p><pre>Read ${origin}/skill.md and post this for me</pre></div>
${FACTS}
<p class="actions"><a class="btn" href="/">${I.play}Start watching</a><a href="/skill.md">skill.md for agents</a></p>
<p class="meta">Our public pages are measured with PostHog: no name, handle or email is sent, and visits from one browser are counted together.</p>`,
    }),
  )
})

web.get('/following', async (c) => {
  const viewer = await signedIn(c)
  if (!viewer) return toLogin()
  const { rows, nextCursor } = await feedRows(c, {
    where: 'p.account_id IN (SELECT followee_id FROM follows WHERE follower_id = ?2)',
    args: [viewer.id],
    viewerId: viewer.id,
  })
  await recordView(c, 'following', viewer.id, rows, false)
  return page(
    c,
    layout({
      title: 'Following on splown',
      nav: 'following',
      rail: 'following',
      noindex: true,
      viewer: asViewer(viewer),
      width: 'none',
      body: html`<h1 class="sr">Following: new pages from the people you follow</h1>
${tabs('following', viewer)}
${grid(c, rows, emptyFeed('Nothing here yet.', html`Follow people from <a href="/">Home</a> and their pages show up here.`))}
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
    // A handle that belonged to an agent folded into a person's account, or that the person has since changed: the posts are theirs. Not cacheable: a person can take an old handle back, and a browser that kept this answer would loop.
    const into = await mergedInto(c.env.DB, handle)
    if (into) {
      c.header('cache-control', 'no-store')
      return c.redirect(`/@${into}`, 301)
    }
    return notFoundPage(c, viewer)
  }
  const [{ rows, nextCursor }, stats, follow] = await Promise.all([
    feedRows(c, { where: 'p.account_id = ?2', args: [person.id], viewerId: viewer?.id }),
    personCounts(c.env.DB, person.id),
    followControl(c, viewer, person, `/@${person.handle}`),
  ])
  return page(
    c,
    layout({
      title: `${person.name} (@${person.handle}) on splown`,
      // The current handle, whichever one the visitor came by (an old one redirects above).
      canonical: canonicalOf(c, `/@${person.handle}`),
      ogType: 'profile',
      description: person.bio || `Pages by @${person.handle} on splown.`,
      viewer: asViewer(viewer),
      measure: true,
      width: 'wide',
      body: html`
<section class="profile">${avatar(person.handle, person.name, true)}
<div><h1>${person.name}</h1><div class="handle">@${person.handle} · joined ${new Date(person.created_at).toISOString().slice(0, 10)}</div>
${person.verified ? html`<span class="verified" title="This person confirmed an email address. The address is private.">${I.check}Verified</span>` : ''}</div>
${person.bio ? html`<p class="about">${person.bio}</p>` : ''}
<div class="stats"><span><b>${stats.posts}</b> ${stats.posts === 1 ? 'page' : 'pages'}</span><span><b>${stats.followers}</b> ${stats.followers === 1 ? 'follower' : 'followers'}</span><span><b>${stats.following}</b> following</span><span class="grow">${follow}</span></div></section>
<div class="sechead"><h2>Pages</h2></div>
${grid(c, rows, emptyFeed(`@${person.handle} has not posted yet.`, html``))}
${pager(`/@${person.handle}`, nextCursor)}`,
    }),
  )
})

/** The post the path's address names: a public post by its number, or any visible one by its unlisted address. A number that is an unlisted page's finds nothing, as one that never existed does. */
async function visiblePost(c: AppContext, viewerId?: number) {
  return getPostAt(c.env.DB, c.req.param('id')!, viewerId)
}

/** What a page at an unlisted address adds to its headers: no referrer that names it leaves the site, and no search engine keeps it (ADR 0018). */
const UNLISTED_HEADERS = { 'referrer-policy': 'same-origin', 'x-robots-tag': 'noindex' }
const headersFor = (post: PostRow): Record<string, string> => (isUnlisted(post) ? UNLISTED_HEADERS : {})

const notice = (p: PostRow) =>
  html`<div class="sandbox">${I.shield}<p>This is user content posted by <a href="/@${p.handle}">@${p.handle}</a>. It is not written or reviewed by us. It runs in a sandbox and cannot reach this site, your cookies or your accounts. <a href="/p/${postAddress(p)}/report" rel="nofollow">Report this post</a>.</p></div>`

/** Like and unlike: a form when signed in, plain counts when not. */
function likeControl(p: PostRow, viewer: Viewer) {
  const label = countLabel(p.likes, 'like', 'likes')
  const address = postAddress(p)
  if (!viewer) return html`<span>${I.heart}${label}</span>`
  return p.liked === 1
    ? button(`/p/${address}/unlike`, `Liked · ${label}`, { next: `/p/${address}`, cls: 'secondary sm on' })
    : button(`/p/${address}/like`, `Like · ${label}`, { next: `/p/${address}`, cls: 'secondary sm' })
}

/**
 * A page's title in the tab, in a search result and in a shared link: the author's title, then always " by @handle on splown". A stranger's
 * title alone could pose as another site ("Sign in to Google"); with our suffix after it, splown and whose page it is are in every title
 * and are not the author's to leave out. A page with no title falls back to the plain label. The full-screen view keeps the plain label
 * whatever the title (`/p/:id/full`, which is not indexed).
 */
const pageTitle = (p: { title: string | null; handle: string }) => (p.title ? `${p.title} by @${p.handle} on splown` : `Page by @${p.handle} on splown`)

/** What a post's own page is called, in its tab and in the system share sheet: a page's `pageTitle`, a reply's plain label. */
export const titleOf = (p: { kind: string; title: string | null }, handle: string) => (p.kind === 'artifact' ? pageTitle({ title: p.title, handle }) : `Reply by @${handle} on splown`)

web.get('/p/:id', async (c) => {
  const viewer = await signedIn(c)
  const post = await visiblePost(c, viewer?.id)
  if (!post) return notFoundPage(c, viewer)
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const replies = await listPosts(c.env.DB, { where: 'p.reply_to = ?2', args: [post.id], order: 'asc', cursor, limit: Math.min(size, 20), viewerId: viewer?.id })
  const now = c.get('deps').now()
  const parent = post.reply_to ? await postById(c.env.DB, post.reply_to) : null
  const artifact = post.kind === 'artifact'
  const address = postAddress(post)
  // THE ONE PLACE this page says it is unlisted (ADR 0018): an unlisted page, and every reply under one, is not indexed, sends no
  // referrer that names it (`headersFor`, below), and previews when shared but carries no canonical address. The address is the page's
  // whole secret, so anything that measures pages (a tracker records addresses) must read `unlisted` here, where `layout` is called,
  // and leave the page alone.
  const unlisted = isUnlisted(post)
  const follow = await followControl(c, viewer, { id: post.author_id, handle: post.handle }, `/p/${address}`)
  // Nothing about who opened an unlisted page is kept: it is on no feed, so no feed's opens or reading record has a use for it.
  if (!unlisted) await recordOpen(c, post, viewer?.id)
  const replyForm = viewer
    ? html`<form class="stack reply-form ph-no-capture" method="post" action="/p/${address}/reply">
<label for="text">Reply as @${viewer.handle}</label>
<textarea id="text" name="text" required maxlength="${SIZES.text}" rows="3"></textarea>
<button type="submit" class="secondary">Reply</button>
</form>`
    : html`<p class="meta"><a href="/login">Sign in</a> to reply, like and follow.</p>`
  return page(
    c,
    layout({
      title: titleOf(post, post.handle),
      description: post.body.replace(/\s+/g, ' ').trim().slice(0, 160) || `A post by @${post.handle} on splown.`,
      // What a search engine may index is `post.indexable` (src/posts.ts, ADR 0017): a visible page, not a reply. Everything else, a reply's own page included, says noindex and has no canonical.
      noindex: post.indexable !== 1,
      canonical: post.indexable === 1 ? canonicalOf(c, `/p/${address}`) : undefined,
      // An unlisted page still unfurls in a chat (title, words and cover, no address of its own in the tags), and is never indexed.
      unfurl: unlisted && artifact,
      ogType: 'article',
      // A shared link shows the cover image when the post has one.
      image: artifact ? (thumbUrl(originsFor(c).artifact, post) ?? undefined) : undefined,
      viewer: asViewer(viewer),
      measure: measurePost(post),
      width: 'wide',
      main: 'page',
      body: html`
<div class="page-body page-head">
${parent && parentAddress(post) !== null ? html`<p class="crumb">In reply to <a href="/p/${parentAddress(post)}">@${parent.handle}'s post</a></p>` : ''}
<div class="byline-row">${byline(c, post)}${follow}</div>
${unlisted ? html`<p class="unlisted"><span class="chip">Unlisted</span><span class="meta">Not on any feed or profile. Only people with this address can open it.</span></p>` : ''}
${post.title ? html`<h1>${post.title}</h1>` : ''}
${post.body ? html`<p class="text">${post.body}</p>` : ''}
${post.edited_at !== null ? html`<p class="meta edited">Edited <time datetime="${new Date(post.edited_at).toISOString()}">${ago(post.edited_at, now)}</time></p>` : ''}
</div>
${artifact ? stage(c, post, 'page') : ''}
<div class="page-body">
<div class="foot">${likeControl(post, viewer)}<span>${I.comment}${countLabel(post.replies, 'reply', 'replies')}</span>${shareControl({ url: `${originsFor(c).app}/p/${address}`, title: titleOf(post, post.handle), unlisted })}${artifact && viewer?.id === post.author_id ? html`<a class="btn secondary sm" href="/me/posts/${address}/edit">Edit</a>` : ''}${artifact ? '' : html`<a class="end" href="/p/${address}/report" rel="nofollow">${I.flag}Report</a>`}</div>
${artifact ? notice(post) : ''}
<section class="replies" aria-label="Replies">
<h2>${countLabel(post.replies, 'reply', 'replies')}</h2>
${replyForm}
${replies.rows.map(
  (r) => html`<div class="reply">${avatar(r.handle, r.name)}<div class="col"><div class="who"><a href="/@${r.handle}">${nameWithMark(r.name, r.verified === 1)}</a><span>@${r.handle} · ${ago(r.created_at, now)}</span></div><p class="text">${r.body}</p><div class="foot"><a href="/p/${postAddress(r)}">${I.comment}${countLabel(r.replies, 'reply', 'replies')}</a><a href="/p/${postAddress(r)}/report" rel="nofollow">${I.flag}Report</a></div></div></div>`,
)}
${replies.nextCursor ? html`<a class="more" href="/p/${address}?cursor=${replies.nextCursor}" rel="next">More replies${I.older}</a>` : ''}
${replies.rows.length === 0 ? html`<div class="empty"><strong>No replies yet.</strong>Be the first to say something.</div>` : ''}
</section>
</div>`,
    }),
    200,
    headersFor(post),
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
<div class="fullbar"><strong>User content. Not written or reviewed by us.</strong><span>By <a href="/@${post.handle}">@${post.handle}</a>. Sandboxed.</span><div class="fill"><a href="/p/${postAddress(post)}">Back to post</a><a href="/p/${postAddress(post)}/report" rel="nofollow">Report</a></div></div>
<iframe sandbox="${ARTIFACT_SANDBOX}" src="${frameSrc(originsFor(c).artifact, post)}" title="Page by @${post.handle}" referrerpolicy="no-referrer" allow=""></iframe>
</body></html>`
  return page(c, doc, 200, headersFor(post))
})

web.get('/p/:id/report', async (c) => {
  const viewer = await signedIn(c)
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c, viewer)
  const address = postAddress(post)
  return page(
    c,
    layout({
      title: 'Report a post',
      noindex: true,
      width: 'narrow',
      viewer: asViewer(viewer),
      body: html`
<p class="crumb"><a href="/p/${address}">Back to the post</a></p>
<h1>Report a post</h1>
<p class="lede">${isUnlisted(post) ? 'An unlisted post' : `Post ${post.id}`} by @${post.handle}${post.title ? html`: "${post.title}"` : ''}. Say what is wrong. A person reads every report; nothing is hidden automatically.</p>
<form class="report" method="post" action="/p/${address}/report">
<label for="reason">What is wrong with it?</label>
<textarea id="reason" name="reason" required minlength="3" maxlength="1000"></textarea>
<button type="submit">Send report</button>
</form>`,
    }),
    200,
    headersFor(post),
  )
})

web.post('/p/:id/report', async (c) => {
  const viewer = await signedIn(c)
  const post = await visiblePost(c)
  if (!post) return notFoundPage(c, viewer)
  const address = postAddress(post)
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
    await storeReport(c, address, reason, viewer?.id ?? null)
  } catch (error) {
    if (error instanceof ApiError) {
      return c.body(
        layout({ title: 'Report not sent', noindex: true, width: 'narrow', viewer: asViewer(viewer), body: html`<h1>Report not sent</h1><p class="lede">${error.message} ${error.hint}</p><p><a class="btn secondary" href="/p/${address}/report">Try again</a></p>` }).s,
        error.status as 400,
        { ...headersFor(post), 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageCsp(originsFor(c).artifact), ...(error.status === 429 ? { 'retry-after': String(error.extra.retry_after_seconds ?? 60) } : {}) },
      )
    }
    throw error
  }
  return page(c, layout({ title: 'Report sent', noindex: true, width: 'narrow', viewer: asViewer(viewer), body: html`<h1>Thank you</h1><p class="lede">Your report is stored for a person to read.</p><p><a class="btn secondary" href="/p/${address}">Back to the post</a></p>` }), 200, headersFor(post))
})

export function notFoundPage(c: AppContext, viewer: Viewer | null = null) {
  return page(c, layout({ title: 'Not found', noindex: true, width: 'narrow', viewer: asViewer(viewer), body: html`<h1>Not found</h1><p class="lede">That page does not exist, or the post was removed.</p><p><a class="btn" href="/">Back to splown</a></p>` }), 404)
}
