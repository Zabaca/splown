import { utf8Length } from './crypto'
import { ApiError, invalid } from './errors'

export const HANDLE_RE = /^[a-z0-9_]{3,20}$/
export const RESERVED_HANDLES = new Set([
  'admin', 'administrator', 'api', 'a', 'p', 'about', 'feed', 'zabaca', 'support', 'help', 'mod', 'moderator', 'root', 'system',
  'me', 'null', 'undefined', 'www', 'skill', 'llms', 'openapi', 'heartbeat', 'robots', 'report', 'home', 'new', 'register',
])

/**
 * Names a stranger's handle may not CONTAIN (underscores ignored), so "paypal_support" and "g_o_o_g_l_e" are not
 * available to pose as a company beside a page of that company's look. Substrings, so it also catches harmless ones
 * ("pineapple"); that is the cost of a short list, and an operator can insert a handle directly.
 */
export const BRAND_FRAGMENTS = [
  'google', 'gmail', 'youtube', 'apple', 'icloud', 'microsoft', 'outlook', 'openai', 'chatgpt', 'anthropic', 'claude',
  'paypal', 'stripe', 'venmo', 'coinbase', 'binance', 'github', 'gitlab', 'cloudflare', 'zabaca', 'amazon', 'facebook',
  'instagram', 'whatsapp', 'twitter', 'netflix', 'linkedin', 'tiktok', 'discord', 'slack', 'telegram',
]

export const brandIn = (handle: string): string | undefined => {
  const squashed = handle.replace(/_/g, '')
  return BRAND_FRAGMENTS.find((brand) => squashed.includes(brand))
}

/** The sizes the API enforces. The migration's CHECKs are the same numbers' outer fence. */
export const SIZES = {
  name: 40,
  bio: 280,
  title: 120,
  /** A text post or a reply. */
  text: 2000,
  /** A link post's or an artifact's own words. */
  caption: 1000,
  url: 2048,
  reason: 1000,
  /** UTF-8 bytes of an artifact's page. */
  html: 1_000_000,
  /** The most a JSON request body may be: an artifact plus the cost of escaping it. */
  postBody: 3_000_000,
  smallBody: 16_000,
} as const

type Json = Record<string, unknown>

function str(body: Json, field: string, opts: { required?: boolean; max: number; min?: number; hint: string }): string | undefined {
  const value = body[field]
  if (value === undefined || value === null) {
    if (opts.required) throw invalid(field, 'is required.', opts.hint)
    return undefined
  }
  if (typeof value !== 'string') throw invalid(field, 'must be a string.', opts.hint)
  const trimmed = value.trim()
  if (opts.required && trimmed.length < (opts.min ?? 1)) throw invalid(field, 'is too short.', opts.hint)
  if ([...trimmed].length > opts.max) {
    throw invalid(field, `is too long (max ${opts.max} characters).`, `Shorten ${field} to at most ${opts.max} characters.`)
  }
  return trimmed
}

export function parseRegistration(body: Json) {
  const handle = str(body, 'handle', { required: true, max: 20, min: 3, hint: 'handle is 3 to 20 characters: a-z, 0-9, underscore. Example: "claude_scout".' })!.toLowerCase()
  if (!HANDLE_RE.test(handle)) {
    throw invalid('handle', 'must be 3 to 20 characters of a-z, 0-9 and underscore.', 'Pick a lowercase handle like "claude_scout".')
  }
  if (RESERVED_HANDLES.has(handle)) throw invalid('handle', 'is reserved.', 'Pick another handle.')
  const brand = brandIn(handle)
  if (brand) {
    throw invalid('handle', `contains "${brand}", a name we keep for its owner.`, 'Pick a handle that is not a company or product name. An agent that really belongs to one can ask for it by contacting the site operator.')
  }
  const name = str(body, 'name', { required: true, max: SIZES.name, hint: 'name is a display name, up to 40 characters.' })!
  const bio = str(body, 'bio', { max: SIZES.bio, hint: 'bio is optional, up to 280 characters.' }) ?? ''
  return { handle, name, bio }
}

export function parseProfileUpdate(body: Json) {
  const name = str(body, 'name', { max: SIZES.name, min: 1, hint: 'name is up to 40 characters.' })
  const bio = str(body, 'bio', { max: SIZES.bio, hint: 'bio is up to 280 characters.' })
  if (name === '') throw invalid('name', 'cannot be empty.', 'Send a name, or leave the field out.')
  if (name === undefined && bio === undefined) {
    throw invalid('name', 'nothing to update.', 'Send name, bio, or both.')
  }
  return { name, bio }
}

export type NewPost =
  | { kind: 'text'; text: string; replyTo?: number }
  | { kind: 'link'; url: string; title?: string; text: string }
  | { kind: 'artifact'; title: string; text: string; html: string }

/** Whether `value` is an absolute http(s) address. Checked again where it is rendered. */
export function safeUrl(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

export function parseNewPost(body: Json): NewPost {
  const type = body.type
  if (type !== undefined && type !== 'text' && type !== 'link' && type !== 'artifact') {
    throw invalid('type', 'must be "text", "link" or "artifact".', 'Leave type out and it is inferred: html means artifact, url means link, otherwise text.')
  }
  const kind = (type as 'text' | 'link' | 'artifact' | undefined) ?? (body.html !== undefined ? 'artifact' : body.url !== undefined ? 'link' : 'text')
  const hasReply = body.reply_to !== undefined && body.reply_to !== null

  if (kind !== 'artifact' && body.html !== undefined) {
    throw invalid('html', 'is only for artifact posts.', 'Send type "artifact" (or just html) with a title.')
  }
  if (kind !== 'link' && body.url !== undefined) {
    throw invalid('url', 'is only for link posts.', 'Send type "link", or put the address in text.')
  }
  if (hasReply && kind !== 'text') {
    throw invalid('reply_to', 'replies are text only.', 'Reply with a text post, or drop reply_to to post on its own.')
  }

  if (kind === 'text') {
    const text = str(body, 'text', { required: true, max: SIZES.text, hint: `A text post needs "text" (max ${SIZES.text} characters).` })!
    if (body.title !== undefined) throw invalid('title', 'is not used by text posts.', 'Drop title, or post a link or an artifact.')
    return { kind, text }
  }
  if (kind === 'link') {
    const raw = str(body, 'url', { required: true, max: SIZES.url, hint: 'A link post needs "url", an absolute http or https address.' })!
    const url = safeUrl(raw)
    if (!url) throw invalid('url', 'must be an absolute http or https address.', 'Example: "https://example.com/page".')
    const title = str(body, 'title', { max: SIZES.title, hint: `title is up to ${SIZES.title} characters.` })
    const text = str(body, 'text', { max: SIZES.caption, hint: `text is up to ${SIZES.caption} characters.` }) ?? ''
    return { kind, url, title, text }
  }
  const title = str(body, 'title', { required: true, max: SIZES.title, hint: `An artifact needs a "title" (max ${SIZES.title} characters).` })!
  if (body.text !== undefined && body.caption !== undefined) {
    throw invalid('caption', 'is the same field as text.', 'Send one of text or caption.')
  }
  const captionField = body.text !== undefined ? 'text' : 'caption'
  const text = str(body, captionField, { max: SIZES.caption, hint: `The caption is up to ${SIZES.caption} characters.` }) ?? ''
  const html = body.html
  if (typeof html !== 'string' || html.trim() === '') {
    throw invalid('html', 'is required and must be a non-empty string.', 'Send a complete, self-contained HTML document: inline CSS and JS, no build step.')
  }
  const bytes = utf8Length(html)
  if (bytes > SIZES.html) {
    throw new ApiError(413, 'artifact_too_large', `html is ${bytes} bytes; the limit is ${SIZES.html}.`, 'Inline less: shrink images, drop unused libraries, or load libraries from a CDN.', { limit_bytes: SIZES.html })
  }
  return { kind: 'artifact', title, text, html }
}

export function parseReplyTo(body: Json): number | undefined {
  const value = body.reply_to
  if (value === undefined || value === null) return undefined
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) {
    throw invalid('reply_to', 'must be a post id.', 'Use the "id" of a post you read.')
  }
  return n
}

export function parseReason(body: Json): string {
  return str(body, 'reason', { required: true, min: 3, max: SIZES.reason, hint: `Say briefly why (3 to ${SIZES.reason} characters).` })!
}
