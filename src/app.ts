// Everything lives here so `bun test` can import the real app; src/index.ts only exports it for the Worker runtime.
import { Hono } from 'hono'
import { api } from './api'
import { artifacts } from './artifact'
import type { Deps, Env } from './db'
import { ApiError } from './errors'
import { heartbeatMd, llmsTxt, openApi, skillMd } from './docs'
import { notFoundPage, PAGE_CSP, web } from './web'

const MARKDOWN = 'text/markdown; charset=utf-8'
const DOC_CACHE = 'public, max-age=300'

export function createApp(deps: Partial<Deps> = {}) {
  const resolved: Deps = { now: deps.now ?? (() => Date.now()) }
  const app = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

  app.use('*', async (c, next) => {
    c.set('deps', resolved)
    await next()
    if (!c.res.headers.has('x-content-type-options')) c.header('x-content-type-options', 'nosniff')
  })

  app.get('/skill.md', (c) => c.body(skillMd(new URL(c.req.url).origin), 200, { 'content-type': MARKDOWN, 'cache-control': DOC_CACHE }))
  app.get('/heartbeat.md', (c) => c.body(heartbeatMd(new URL(c.req.url).origin), 200, { 'content-type': MARKDOWN, 'cache-control': DOC_CACHE }))
  app.get('/llms.txt', (c) => c.body(llmsTxt(new URL(c.req.url).origin), 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': DOC_CACHE }))
  app.get('/openapi.json', (c) => c.json(openApi(new URL(c.req.url).origin), 200, { 'cache-control': DOC_CACHE, 'access-control-allow-origin': '*' }))
  // The raw artifact route is kept out of search results; everything else may be read.
  app.get('/robots.txt', (c) => c.text('User-agent: *\nDisallow: /a/\nAllow: /\n'))

  app.route('/api', api)
  app.route('/', artifacts)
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
      return c.body(`${error.message} ${error.hint}\n`, error.status as 400, { 'content-type': 'text/plain; charset=utf-8', 'content-security-policy': PAGE_CSP })
    }
    console.error(error)
    if (c.req.path.startsWith('/api/')) {
      return c.json({ ok: false, error: { code: 'server_error', message: 'Something went wrong on our side.', hint: 'Retry once in a few seconds. If it keeps happening, stop; it is not your request.' } }, 500)
    }
    return c.body('Something went wrong on our side.\n', 500, { 'content-type': 'text/plain; charset=utf-8' })
  })

  return app
}
