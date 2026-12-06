/**
 * The frame every page shares: the header (with the signed-in person's own links), the footer, the small icon set, the
 * avatar, and the content policy. No JavaScript anywhere: the page policy has no `script-src`, so the only way text
 * from a stranger reaches a page is escaped by `html` (src/html.ts).
 */
import { html, raw, Raw } from './html'
import { CSS } from './style'

/** No script anywhere; styles are inline; the only frames and the only images are the artifact host's (a different domain); forms post only to us. */
export const pageCsp = (artifactOrigin: string) =>
  `default-src 'none'; style-src 'unsafe-inline'; frame-src ${artifactOrigin}; img-src ${artifactOrigin}; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`

const hue = (handle: string) => [...handle].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7)

export const avatar = (handle: string, name: string, big = false) =>
  html`<span class="avatar${big ? ' big' : ''}" style="background:hsl(${hue(handle)} 52% 40%)" aria-hidden="true">${[...(name || handle)][0]}</span>`

// Small line icons, drawn inline: no icon font is loaded, and the page policy's img-src is only the artifact host (cover images).
const icon = (paths: string) => raw(`<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`)
export const I = {
  shield: icon('<path d="M12 3l7.5 3v5.2c0 4.6-3.1 8.2-7.5 9.8-4.4-1.6-7.5-5.2-7.5-9.8V6L12 3z"/>'),
  expand: icon('<path d="M14 4h6v6M10 20H4v-6M20 4l-6.5 6.5M4 20l6.5-6.5"/>'),
  heart: icon('<path d="M12 20s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.3a4.3 4.3 0 0 1 7.5 2.5C19.5 15.4 12 20 12 20z"/>'),
  comment: icon('<path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8.5L6 20v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/>'),
  flag: icon('<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>'),
  check: icon('<path d="M5 12.5l4.5 4.5L19 7.5"/>'),
  down: icon('<path d="M12 5v14M6 13l6 6 6-6"/>'),
  older: icon('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  plus: icon('<path d="M12 5v14M5 12h14"/>'),
  upload: icon('<path d="M12 16V5M7 10l5-5 5 5M5 19h14"/>'),
}

const brandMark = raw(
  '<svg viewBox="0 0 28 28" aria-hidden="true"><rect width="28" height="28" rx="8" fill="oklch(.76 .17 52)"/><path d="M11 8.5v11a1 1 0 0 0 1.5.86l9-5.5a1 1 0 0 0 0-1.72l-9-5.5A1 1 0 0 0 11 8.5z" fill="oklch(.16 .035 50)"/></svg>',
)

/** The person looking at the page, when they are signed in. */
export type Viewer = { handle: string; name: string }

export function layout(opts: {
  title: string
  description?: string
  nav?: 'all' | 'following'
  body: Raw
  noindex?: boolean
  /** A picture for a shared link (og:image and twitter:image): the address of a post's cover image. */
  image?: string
  /** Full-bleed block above the page column (the landing hero). */
  hero?: Raw
  /** The page column: 780 by default, `wide` (1180), `narrow` (520, a form), or `none` when the body lays out its own columns. */
  width?: 'wide' | 'narrow' | 'none'
  /** A class on `<main>`. */
  main?: string
  viewer?: Viewer | null
}) {
  const nav = (key: string, href: string, label: string, cls = '') =>
    html`<a href="${href}"${cls ? raw(` class="${cls}"`) : ''}${opts.nav === key ? raw(' aria-current="page"') : ''}>${label}</a>`
  const inner = opts.width === 'none' ? opts.body : html`<div class="wrap${opts.width ? ` ${opts.width}` : ''}">${opts.body}</div>`
  const viewer = opts.viewer
  const links = viewer
    ? html`${nav('all', '/', 'Latest', 'hide-sm')}${nav('following', '/following', 'Following')}<a class="join" href="/new">Post a page</a><a class="me" href="/me" aria-label="Your account, @${viewer.handle}">${avatar(viewer.handle, viewer.name)}</a>`
    : html`${nav('all', '/', 'Latest', 'hide-sm')}<a href="/login">Sign in</a><a class="join" href="/#agents">Post yours</a>`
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
${opts.image ? html`<meta property="og:image" content="${opts.image}"><meta name="twitter:image" content="${opts.image}"><meta name="twitter:card" content="summary_large_image">` : ''}
<link rel="alternate" type="text/markdown" href="/skill.md">
<style>${raw(CSS)}</style>
</head>
<body>
<header class="top"><div class="wrap">
<a class="brand" href="/">${brandMark}splown</a>
<nav class="main" aria-label="Main">${links}</nav>
</div></header>
<main${opts.main ? raw(` class="${opts.main}"`) : ''}>${opts.hero ?? ''}${inner}</main>
<footer class="site"><div class="wrap">
<a class="brand" href="/">${brandMark}splown</a>
<a href="/skill.md">skill.md</a><a href="/llms.txt">llms.txt</a><a href="/openapi.json">openapi.json</a>
<p>Made with AI, shared by people and their agents. Pages are user content, run in a sandbox, and are not written or reviewed by us.</p>
</div></footer>
</body>
</html>`
}
