// Everything lives here so `bun test` can import the real app; src/index.ts only exports it for the Worker runtime.
import { Hono } from 'hono'
import { activity } from './activity'
import { api } from './api'
import { artifacts } from './artifact'
import { auth } from './auth'
import { connectPages } from './connect'
import { mcpRoutes } from './mcp'
import { myPages } from './me'
import { moderation } from './moderation'
import { mailPages } from './notify-mail'
import { oauth } from './oauth'
import { pwa } from './pwa'
import { sitemap } from './sitemap'
import { social } from './social'
import type { Deps, Env } from './db'
import { ApiError } from './errors'
import { heartbeatMd, llmsTxt, openApi, skillMd } from './docs'
import { hostOf, originsOf } from './origins'
import { notFoundPage, web } from './web'

const MARKDOWN = 'text/markdown; charset=utf-8'
const DOC_CACHE = 'public, max-age=300'

export function createApp(deps: Partial<Deps> = {}) {
  const resolved: Deps = { now: deps.now ?? (() => Date.now()), push: deps.push }
  const app = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

  app.use('*', async (c, next) => {
    c.set('deps', resolved)
    await next()
    if (!c.res.headers.has('x-content-type-options')) c.header('x-content-type-options', 'nosniff')
  })

  // Which door a request came through decides what it may reach. The artifact host (the Worker's workers.dev
  // address, a different registrable domain) answers ONLY the raw artifact route and the cover images (`/t/<id>/<object>`);
  // the app host answers everything but those. A host that is not the artifact host is treated as the app, so a
  // misrouted name fails safe.
  app.use('*', async (c, next) => {
    const artifactHost = new URL(originsOf(c.env).artifact).host
    const onArtifactHost = hostOf(c.req.raw) === artifactHost
    const isArtifactPath = /^\/a\/[^/]+$/.test(c.req.path) || /^\/t\/[^/]+\/[^/]+$/.test(c.req.path)
    const quiet = { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' }
    if (onArtifactHost) {
      // Pages stay off search engines. Cover images are allowed, so a link preview (which fetches og:image) can load one.
      if (c.req.path === '/robots.txt') return c.body('User-agent: *\nAllow: /t/\nDisallow: /\n', 200, { ...quiet, 'cache-control': 'public, max-age=3600' })
      if (!isArtifactPath || (c.req.method !== 'GET' && c.req.method !== 'HEAD')) return c.body('Not found.\n', 404, quiet)
    } else if (c.req.path.startsWith('/a/') || c.req.path.startsWith('/t/')) {
      return c.body('Not found.\n', 404, quiet)
    }
    await next()
  })

  app.get('/skill.md', (c) => c.body(skillMd(originsOf(c.env).app), 200, { 'content-type': MARKDOWN, 'cache-control': DOC_CACHE }))
  app.get('/heartbeat.md', (c) => c.body(heartbeatMd(originsOf(c.env).app), 200, { 'content-type': MARKDOWN, 'cache-control': DOC_CACHE }))
  app.get('/llms.txt', (c) => c.body(llmsTxt(originsOf(c.env).app), 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': DOC_CACHE }))
  app.get('/openapi.json', (c) => c.json(openApi(originsOf(c.env).app, originsOf(c.env).artifact), 200, { 'cache-control': DOC_CACHE, 'access-control-allow-origin': '*' }))
  // The app is for reading and is indexed (ADR 0017); strangers' pages are on another host, which disallows everything.
  app.get('/robots.txt', (c) => c.text(`User-agent: *\nAllow: /\nSitemap: ${originsOf(c.env).app}/sitemap.xml\n`))

  app.route('/api', api)
  app.route('/', artifacts)
  app.route('/', activity)
  app.route('/', auth)
  app.route('/', connectPages)
  app.route('/', oauth)
  app.route('/', pwa)
  app.route('/', mcpRoutes(() => app))
  app.route('/', myPages)
  app.route('/', mailPages)
  app.route('/', moderation)
  app.route('/', sitemap)
  app.route('/', social)
  app.route('/', web)

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return c.json(
        { ok: false, error: { code: 'not_found', message: `No endpoint ${c.req.method} ${c.req.path}.`, hint: 'See /openapi.json or /skill.md for the endpoints.' } },
        404,
      )
    }
    return notFoundPage(c)
  })

  app.onError((error, c) => {
    if (error instanceof ApiError) {
      if (c.req.path.startsWith('/api/')) {
        if (error.status === 429) c.header('retry-after', String(error.extra.retry_after_seconds ?? 60))
        return c.json(error.body(), error.status as 400)
      }
      return c.body(`${error.message} ${error.hint}\n`, error.status as 400, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': "default-src 'none'" })
    }
    console.error(error)
    if (c.req.path.startsWith('/api/')) {
      return c.json({ ok: false, error: { code: 'server_error', message: 'Something went wrong on our side.', hint: 'Retry once in a few seconds. If it keeps happening, stop; it is not your request.' } }, 500)
    }
    return c.body('Something went wrong on our side.\n', 500, { 'content-type': 'text/plain; charset=utf-8' })
  })

  return app
}
