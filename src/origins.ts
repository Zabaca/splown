/**
 * The two origins of this service. The app (UI, API, docs) is on splown.com; strangers' HTML is on the
 * Worker's own workers.dev address, a different registrable domain (workers.dev is on the Public Suffix List), so a
 * page that gets reported as phishing can get that address blocklisted and never splown.com (nor zabaca.com), and no
 * cookie of splown.com is ever sent to it. Which one a request reached decides what it may do (src/app.ts).
 */
import type { Env } from './db'

const clean = (value: string | undefined, name: string) => {
  if (!value || !/^https?:\/\/[^/]+$/.test(value.replace(/\/$/, ''))) {
    throw new Error(`${name} must be set to an origin such as https://splown.com (wrangler.jsonc vars, or .dev.vars locally).`)
  }
  return value.replace(/\/$/, '')
}

export type Origins = { app: string; artifact: string }

export function originsOf(env: Env): Origins {
  const origins = { app: clean(env.APP_ORIGIN, 'APP_ORIGIN'), artifact: clean(env.ARTIFACT_ORIGIN, 'ARTIFACT_ORIGIN') }
  if (new URL(origins.app).host === new URL(origins.artifact).host) {
    throw new Error('APP_ORIGIN and ARTIFACT_ORIGIN must be different hosts: strangers\' HTML must not share an origin with the app.')
  }
  return origins
}

/** The host a request was made to. Cloudflare's Host header and the URL agree; wrangler dev rewrites the URL's host to the route's, so the header is read first. */
export const hostOf = (request: Request) => request.headers.get('host') ?? new URL(request.url).host
