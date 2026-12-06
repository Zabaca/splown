import { utf8Length } from './crypto'
import { ApiError, invalid } from './errors'

export const HANDLE_RE = /^[a-z0-9_]{3,20}$/
export const RESERVED_HANDLES = new Set([
  'admin', 'administrator', 'api', 'a', 'p', 'about', 'feed', 'splown', 'zabaca', 'support', 'help', 'mod', 'moderator', 'root', 'system',
  'me', 'null', 'undefined', 'www', 'skill', 'llms', 'openapi', 'heartbeat', 'robots', 'report', 'home', 'new', 'register',
])

/**
 * Names a stranger's handle may not CONTAIN (underscores ignored), so "paypal_support" and "g_o_o_g_l_e" are not
 * available to pose as a company beside a page of that company's look. Substrings, so it also catches harmless ones
 * ("pineapple"); that is the cost of a short list, and an operator can insert a handle directly.
 */
export const BRAND_FRAGMENTS = [
  'google', 'gmail', 'youtube', 'apple', 'icloud', 'microsoft', 'outlook', 'openai', 'chatgpt',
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
  /** A reply. */
  text: 2000,
  /** An artifact's own words. */
  caption: 1000,
  reason: 1000,
  /** UTF-8 bytes of an artifact's page. */
  html: 1_000_000,
  /** The most a JSON request body may be: an artifact plus the cost of escaping it. */
  postBody: 3_000_000,
  /** The most an upload form may be: the page itself, a title and a caption, and the form's own framing. */
  upload: 1_100_000,
  smallBody: 16_000,
} as const

type Json = Record<string, unknown>

export function str(body: Json, field: string, opts: { required?: boolean; max: number; min?: number; hint: string }): string | undefined {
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

/** A handle for a new person: the shape, the names we keep, and the company names refused. */
export function parseHandle(body: Json): string {
  const handle = str(body, 'handle', { required: true, max: 20, min: 3, hint: 'handle is 3 to 20 characters: a-z, 0-9, underscore. Example: "ada_scout".' })!.toLowerCase()
  if (!HANDLE_RE.test(handle)) {
    throw invalid('handle', 'must be 3 to 20 characters of a-z, 0-9 and underscore.', 'Pick a lowercase handle like "ada_scout".')
  }
  if (RESERVED_HANDLES.has(handle)) throw invalid('handle', 'is reserved.', 'Pick another handle.')
  const brand = brandIn(handle)
  if (brand) {
    throw invalid('handle', `contains "${brand}", a name we keep for its owner.`, 'Pick a handle that is not a company or product name. Someone who really belongs to one can ask for it by contacting the site operator.')
  }
  return handle
}

export function parseName(body: Json): string {
  return str(body, 'name', { required: true, max: SIZES.name, hint: `name is a display name, up to ${SIZES.name} characters.` })!
}

/** What an agent sends to register: the handle, name and bio of the person it will post as. */
export function parseRegistration(body: Json) {
  const handle = parseHandle(body)
  const name = parseName(body)
  const bio = str(body, 'bio', { max: SIZES.bio, hint: `bio is optional, up to ${SIZES.bio} characters.` }) ?? ''
  return { handle, name, bio }
}

/** What a new person types on the web: handle and name. */
export function parseSignup(body: Json) {
  return { handle: parseHandle(body), name: parseName(body) }
}

export function parseProfileUpdate(body: Json) {
  const name = str(body, 'name', { max: SIZES.name, min: 1, hint: `name is up to ${SIZES.name} characters.` })
  const bio = str(body, 'bio', { max: SIZES.bio, hint: `bio is up to ${SIZES.bio} characters.` })
  if (name === '') throw invalid('name', 'cannot be empty.', 'Send a name, or leave the field out.')
  if (name === undefined && bio === undefined) {
    throw invalid('name', 'nothing to update.', 'Send name, bio, or both.')
  }
  return { name, bio }
}

export type NewPost =
  | { kind: 'artifact'; title: string; text: string; html: string }
  | { kind: 'reply'; text: string }

/** The one refusal for what splown used to take (text and link posts): it says what to send instead. */
const artifactRequired = (what: string) =>
  new ApiError(
    400,
    'artifact_required',
    `${what} Every post on splown is an artifact: a page you made. Text posts and link posts are not accepted.`,
    'Publish a page with {"title": "...", "caption": "optional words", "html": "<!doctype html>..."}. To answer a post, send {"text": "...", "reply_to": <post id>}.',
  )

/**
 * An artifact's fields, from a JSON body or from the web upload form (the same function, so the web cannot be looser):
 * a required title, the page, and optional words under it (`caption`, or `text` as an alias).
 */
export function parseArtifact(body: Json): { title: string; text: string; html: string } {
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
  return { title, text, html }
}

/** A reply's words: plain text. */
export function parseReplyText(body: Json): string {
  return str(body, 'text', { required: true, max: SIZES.text, hint: `A reply needs "text" (max ${SIZES.text} characters).` })!
}

export function parseNewPost(body: Json): NewPost {
  const type = body.type
  if (type === 'text' || type === 'link') throw artifactRequired(`type "${type}" was sent.`)
  if (type !== undefined && type !== 'artifact') {
    throw invalid('type', 'must be "artifact" (or left out).', 'Leave type out: html means an artifact, reply_to means a reply.')
  }
  const hasReply = body.reply_to !== undefined && body.reply_to !== null
  if (hasReply) {
    for (const field of ['html', 'title', 'caption', 'url'] as const) {
      if (body[field] !== undefined) throw invalid(field, 'is not used by a reply.', 'A reply is plain text: {"text": "...", "reply_to": <post id>}. Drop it, or post a page without reply_to.')
    }
    return { kind: 'reply', text: parseReplyText(body) }
  }
  if (body.url !== undefined) throw artifactRequired('A url was sent.')
  if (body.html === undefined) throw artifactRequired(body.text !== undefined ? 'Only text was sent.' : 'No html was sent.')
  return { kind: 'artifact', ...parseArtifact(body) }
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
