/**
 * The frame every page shares: the header (with the signed-in person's own links), the footer, the small icon set, the
 * avatar, and the content policy. The only script a page runs is the one file `/app.js` (src/pwa.ts: it registers the
 * service worker, runs the notifications button and, on public pages, starts measurement): the policy allows
 * script from this origin and, on a measured page, from PostHog's address (`MEASURE_ORIGIN`) and no other, and there is no inline
 * script, so the only way text from a stranger reaches a page is escaped by `html` (src/html.ts).
 */
import { html, raw, Raw } from './html'
import { CSS } from './style'

/**
 * The address PostHog is loaded from and sends to (James, 2026-12-15; docs/adr/0019-public-pages-are-measured-with-posthog-by-browser-not-by-person.md). It
 * is Zabaca's name but not Zabaca's server: `m.zabaca.com` is a CNAME to PostHog's managed reverse proxy (proxyhog.com), so
 * PostHog serves the script and ends the TLS. Allowing it in the policy is trusting PostHog to run script on the page, which is
 * why only a page that is measured allows it (`pageCsp`).
 */
export const MEASURE_ORIGIN = 'https://m.zabaca.com'

/** The tag `layout` writes for a page that asks to be measured, and the start of it that `measured` looks for. */
const MEASURE_TAG = '<meta name="splown-measure" content="'

/** Whether a page carries the marker. A page's policy follows its marker, so what may run is exactly what was asked for. */
export const measured = (page: Raw) => page.s.includes(MEASURE_TAG)

/**
 * Script only from this origin (the one static file /app.js; never inline), and on a page that is measured also from the
 * measurement origin above (array.js and the pieces it loads) and fetches to it (where events go): no other host, no
 * `unsafe-eval`, no wildcard. Every other page, a private one, a token page and an unlisted one included, allows neither.
 * Styles are inline; the only frames are the artifact host's (a different domain), and images come from it or from us (Chrome
 * checks the manifest's icons, which are ours, against img-src, and refuses to install the app without them); the page may
 * fetch only from us (the notifications button), register our service worker, and read our manifest; forms post only to us.
 */
export const pageCsp = (artifactOrigin: string, measuredPage = false) => {
  const measure = measuredPage ? ` ${MEASURE_ORIGIN}` : ''
  return `default-src 'none'; script-src 'self'${measure}; style-src 'unsafe-inline'; connect-src 'self'${measure}; worker-src 'self'; manifest-src 'self'; frame-src ${artifactOrigin}; img-src 'self' ${artifactOrigin}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
}

/**
 * `Cross-Origin-Opener-Policy` for the public pages (every page that can hold a stage). An artifact may open a new tab
 * (ADR 0002, 2026-12-06), and a tab opened by a frame normally keeps a handle on its opener, through which a browser
 * that follows the standard lets it navigate this tab while the reader looks at the new one. With this header the
 * browser opens every tab a cross-origin frame of ours asks for as `noopener`, whatever the page's script asked for,
 * so the new tab has no handle at all. scripts/probe-sandbox.ts checks it in Chromium.
 */
export const PAGE_COOP = 'same-origin'

const hue = (handle: string) => [...handle].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)

export const avatar = (handle: string, name: string, big = false) =>
  html`<span class="avatar${big ? ' big' : ''}" style="background:hsl(${hue(handle)} 52% 40%)" aria-hidden="true">${[...(name || handle)][0]}</span>`

// Small line icons, drawn inline: no icon font is loaded, and the page policy's img-src is only the artifact host (cover images) and ourselves (the app icons).
const icon = (paths: string) => raw(`<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`)
export const I = {
  shield: icon('<path d="M12 3l7.5 3v5.2c0 4.6-3.1 8.2-7.5 9.8-4.4-1.6-7.5-5.2-7.5-9.8V6L12 3z"/>'),
  out: icon('<path d="M14 4h6v6M20 4l-9 9M18 13.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5.5"/>'),
  expand: icon('<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5"/>'),
  heart: icon('<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.3a4.3 4.3 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z"/>'),
  comment: icon('<path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8.5L6 20v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>'),
  flag: icon('<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>'),
  check: icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  down: icon('<path d="M12 5v14M6 13l6 6 6-6"/>'),
  older: icon('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  plus: icon('<path d="M12 5v14M5 12h14"/>'),
  upload: icon('<path d="M12 16V5M7 10l5-5 5 5M5 19h14"/>'),
  bell: icon('<path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  clock: icon('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'),
  home: icon('<path d="M4 11l8-7 8 7v8.5a.5.5 0 0 1-.5.5H15v-6H9v6H4.5a.5.5 0 0 1-.5-.5V11z"/>'),
  people: icon('<circle cx="9" cy="8.5" r="3.2"/><path d="M3 20c0-3.4 2.7-5.5 6-5.5s6 2.1 6 5.5M16 5.6a3.2 3.2 0 0 1 0 5.8M18 14.8c1.8.7 3 2.4 3 5.2"/>'),
  user: icon('<circle cx="12" cy="8.5" r="3.7"/><path d="M4.5 20.5c.6-4 3.5-6 7.5-6s6.9 2 7.5 6"/>'),
  info: icon('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.8v.1"/>'),
  close: icon('<path d="M6 6l12 12M18 6L6 18"/>'),
  menu: icon('<path d="M4 6.5h16M4 12h16M4 17.5h16"/>'),
  share: icon('<path d="M9 7H6a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-3M12 15V4M8.5 7.5L12 4l3.5 3.5"/>'),
  play: icon('<path d="M8 5.5v13l11-6.5-11-6.5z"/>'),
}

/**
 * The Share control, one for the post page and /me/posts (the script is the one block in /app.js marked `data-share`). `url` is the page's
 * whole address, written by the caller from `postAddress` on the app origin, and is the only address the script ever shares: it never
 * reads `location`. It is a `<details>`, so with no script it still works: pressing it opens the same read-only field holding the
 * address, ready to select and copy by hand. With script, a press shares through the system sheet or copies and says so, and opens the
 * field itself only when both fail. An unlisted address is the page's only key, so its label says that. `shown` opens the field to begin
 * with (/me/posts leaves an unlisted page's address in view). On a measured page (autocapture sends an element's attributes, ADR 0019) the
 * address in `data-url` and the field is a public post's, which is public anyway; an unlisted page is never measured.
 */
export function shareControl(opts: { url: string; title: string; unlisted: boolean; shown?: boolean }) {
  const label = opts.unlisted ? 'Share unlisted link' : 'Share'
  return html`<details class="share" data-share data-url="${opts.url}" data-title="${opts.title}"${opts.shown ? raw(' open') : ''}>
<summary class="btn secondary sm">${I.share}<span data-share-label>${label}</span></summary>
<input class="addr" type="text" readonly value="${opts.url}" size="40" aria-label="${opts.unlisted ? 'The unlisted address of this page' : 'The address of this page'}" data-share-field>
<span class="sr" role="status" aria-live="polite" data-share-live></span></details>`
}

export const brandMark = raw(
  '<svg viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="8" fill="oklch(.76 .17 52)"/><path d="M11 8.5v11a1 1 0 0 0 1.5.86l9-5.5a1 1 0 0 0 0-1.72l-9-5.5A1 1 0 0 0 11 8.5z" fill="oklch(.16 .035 50)"/></svg>',
)

/** The bell in the header: a link to the activity page, with the number of unread notifications. */
const bell = (unread: number, current: boolean) =>
  html`<a class="bell ph-no-capture" href="/activity" aria-label="Activity${unread ? `, ${unread > 99 ? 'more than 99' : unread} unread` : ''}"${current ? raw(' aria-current="page"') : ''}>${I.bell}${unread ? html`<span class="badge">${unread > 99 ? '99+' : unread}</span>` : ''}</a>`

/** The person looking at the page, when they are signed in. */
export type Viewer = { handle: string; name: string; /** How many notifications are unread (the bell's badge). */ unread?: number }

/**
 * The rail: Home, Latest, Following, Activity and You (when signed in), About. It is written once and every page carries it. From
 * 1200 px on a feed page (Home, Latest, Following) it is the left column; everywhere else it is a drawer that slides in from the left
 * over a dimmed backdrop, opened by the menu button in the header. With no script the drawer is the `#menu` fragment
 * (`:target`): the button is a link to it, and the backdrop and the close button are links to a fragment that matches
 * nothing, so the page does not jump. /app.js adds focus handling, Escape, `aria-expanded` and the scroll lock (src/pwa.ts).
 */
function rail(current: string | undefined, viewer?: Viewer | null) {
  const item = (key: string, href: string, icon: Raw, label: string) =>
    html`<a href="${href}"${current === key ? raw(' aria-current="page"') : ''}>${icon}<span>${label}</span></a>`
  return html`<aside class="rail" id="menu"><a class="railscrim" href="#closed" tabindex="-1" aria-hidden="true"></a><div class="railpanel">
<div class="railhead"><a class="navclose" href="#closed" aria-label="Close menu">${I.close}</a><a class="brand" href="/">${brandMark}splown</a></div>
<nav aria-label="Browse">
${item('home', '/', I.home, 'Home')}${item('latest', '/latest', I.clock, 'Latest')}${item('following', '/following', I.people, 'Following')}${viewer ? html`${item('activity', '/activity', I.bell, 'Activity')}${item('me', '/me', I.user, 'You')}` : ''}
<hr>
${item('about', '/about', I.info, 'About splown')}
</nav></div></aside>`
}

/** Which rail entry a page marks as current: its own feed page, else the one the header's `nav` names. */
const railCurrent = (opts: { rail?: 'home' | 'latest' | 'following'; nav?: 'all' | 'latest' | 'following' | 'activity' | 'about' }) => opts.rail ?? (opts.nav === 'all' ? 'home' : opts.nav)

export function layout(opts: {
  title: string
  description?: string
  nav?: 'all' | 'latest' | 'following' | 'activity' | 'about'
  body: Raw
  noindex?: boolean
  /**
   * The address a search engine should index this page at, whole (`APP_ORIGIN` and a path, never a query): given only by a page that
   * may be indexed, never with `noindex`. It writes the canonical link and the Open Graph tags a shared link and a result are made from.
   */
  canonical?: string
  /**
   * A page that is not indexed but is shared as a link (an unlisted page): its Open Graph title, description and type, so a chat can unfurl
   * it, and no canonical link and no og:url. Not with `canonical`, and with `noindex`.
   */
  unfurl?: boolean
  /** The Open Graph type with `canonical`: `article` for a post, `profile` for a person, `website` (the default) for the rest. */
  ogType?: 'website' | 'article' | 'profile'
  /** A picture for a shared link (og:image and twitter:image): the address of a post's cover image. */
  image?: string
  /** The first-visit splash: it is the whole page (no header, no footer), the head still every page's. */
  splash?: Raw
  /** A feed page (Home, Latest, Following): the left rail on wide screens, with this entry marked as the current one. */
  rail?: 'home' | 'latest' | 'following'
  /** The page column: 780 by default, `wide` (the full window, a gutter either side), `narrow` (520, a form), or `none` when the body lays out its own columns. */
  width?: 'wide' | 'narrow' | 'none'
  /** A class on `<main>`. */
  main?: string
  viewer?: Viewer | null
  /**
   * Ask to be measured (ADR 0019): the page carries the marker `/app.js` looks for, holding only whether a person is signed in.
   * Off unless a page says so, and only a public page should (see `measure` at its call sites in src/web.ts).
   */
  measure?: boolean
}) {
  const nav = (key: string, href: string, label: string, cls = '') =>
    html`<a href="${href}"${cls ? raw(` class="${cls}"`) : ''}${opts.nav === key ? raw(' aria-current="page"') : ''}>${label}</a>`
  const inner = opts.width === 'none' ? opts.body : html`<div class="wrap${opts.width ? ` ${opts.width}` : ''}">${opts.body}</div>`
  const viewer = opts.viewer
  const links = viewer
    ? html`${nav('all', '/', 'Home', 'hide-sm feedlink')}${nav('latest', '/latest', 'Latest', 'hide-sm feedlink')}${nav('following', '/following', 'Following', 'feedlink')}<a class="join" href="/new">Post<span class="hide-xs"> a page</span></a>${bell(viewer.unread ?? 0, opts.nav === 'activity')}<a class="me ph-no-capture" href="/me" aria-label="Your account, @${viewer.handle}">${avatar(viewer.handle, viewer.name)}</a>`
    : html`${nav('all', '/', 'Home', 'hide-sm feedlink')}${nav('latest', '/latest', 'Latest', 'hide-sm feedlink')}<a href="/login">Sign in</a><a class="join" href="/about#agents">Post yours</a>`
  const description = opts.description ?? 'Share what you made with AI. Your agent can post it for you, no signup or tokens. AI-made is welcome here.'
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#14121a">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="splown">
<meta name="apple-mobile-web-app-status-bar-style" content="black">
<title>${opts.title}</title>
<meta name="description" content="${description}">
${opts.noindex ? raw('<meta name="robots" content="noindex">') : ''}
${opts.canonical ? html`<link rel="canonical" href="${opts.canonical}"><meta property="og:title" content="${opts.title}"><meta property="og:description" content="${description}"><meta property="og:url" content="${opts.canonical}"><meta property="og:type" content="${opts.ogType ?? 'website'}"><meta property="og:site_name" content="splown">` : opts.unfurl ? html`<meta property="og:title" content="${opts.title}"><meta property="og:description" content="${description}"><meta property="og:type" content="${opts.ogType ?? 'website'}"><meta property="og:site_name" content="splown">` : ''}
${opts.image ? html`<meta property="og:image" content="${opts.image}"><meta name="twitter:image" content="${opts.image}"><meta name="twitter:card" content="summary_large_image">` : ''}
<link rel="alternate" type="text/markdown" href="/skill.md">
${opts.measure ? raw(`${MEASURE_TAG}${opts.viewer ? 'signed-in' : 'visitor'}">`) : ''}
<style>${raw(CSS)}</style>
<script src="/app.js" defer></script>
</head>
<body${opts.rail ? raw(' class="has-rail"') : opts.splash ? raw(' class="splashing"') : ''}>
${
  opts.splash
    ? html`<main class="splashmain">${opts.splash}</main>`
    : html`<header class="top"><div class="wrap">
<div class="lead"><a class="menubtn" href="#menu" aria-controls="menu" aria-label="Menu">${I.menu}</a><a class="brand" href="/">${brandMark}splown</a></div>
<nav class="main" aria-label="Main">${links}</nav>
</div></header>
${opts.rail ? html`<div class="shell">${rail(opts.rail, viewer)}<main class="feedmain">${inner}</main></div>` : html`${rail(railCurrent(opts), viewer)}<main${opts.main ? raw(` class="${opts.main}"`) : ''}>${inner}</main>`}
<footer class="site"><div class="wrap">
<a class="brand" href="/">${brandMark}splown</a>
<a href="/about">About</a><a href="/skill.md">skill.md</a><a href="/llms.txt">llms.txt</a><a href="/openapi.json">openapi.json</a>
<p>Made with AI, shared by people and their agents. Pages are user content, run in a sandbox, and are not written or reviewed by us.</p>
</div></footer>`
}
</body>
</html>`
}
