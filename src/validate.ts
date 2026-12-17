import { parseRef, VISIBILITIES, type Visibility } from './address'
import { utf8Length } from './crypto'
import { ApiError, invalid } from './errors'
import { parseThumbnail, THUMB_MAX_BYTES, THUMB_MAX_SIDE, type ThumbImage } from './thumb'

export const HANDLE_RE = /^[a-z0-9_]{3,20}$/
export const RESERVED_HANDLES = new Set([
  'admin', 'administrator', 'api', 'a', 'p', 'about', 'feed', 'splown', 'zabaca', 'support', 'help', 'mod', 'moderator', 'root', 'system',
  'me', 'null', 'undefined', 'www', 'skill', 'llms', 'openapi', 'heartbeat', 'robots', 'sitemap', 'report', 'home', 'new', 'register',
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

/** The most UTF-8 bytes of one page (artifact HTML). Every message, doc and cap that names this size reads it from here (SIZES.html). */
export const HTML_MAX_BYTES = 5_000_000
/** A JSON string may need up to this many times its bytes once escaped (quotes, backslashes and newlines take two); a page made mostly of such characters still fits. Past it the body is refused, not the page. */
const JSON_ESCAPE_ALLOWANCE = 2
/** The most a form's or JSON body's framing (field names, braces, the title and caption) may add around a page and its cover. */
const FRAMING_BYTES = 100_000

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
  /** A post's link, in characters, as sent and as stored. */
  link: 500,
  /** UTF-8 bytes of an artifact's page. */
  html: HTML_MAX_BYTES,
  /** The most a JSON request body may be, for a new post and for a change to one (a replaced page and a cover may come together): a page and the cost of escaping it, a cover image as base64, and the JSON around them. */
  postBody: HTML_MAX_BYTES * JSON_ESCAPE_ALLOWANCE + Math.ceil(THUMB_MAX_BYTES / 3) * 4 + FRAMING_BYTES,
  /** The most a cover image may be, in bytes of the image itself (not its base64). */
  thumb: THUMB_MAX_BYTES,
  /** The most pixels a cover image may have on one side. */
  thumbSide: THUMB_MAX_SIDE,
  /** The most an upload form may be: the page itself, a cover image, a title and a caption, and the form's own framing. */
  upload: HTML_MAX_BYTES + THUMB_MAX_BYTES + FRAMING_BYTES,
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
  | { kind: 'artifact'; title: string; text: string; html: string; thumbnail: ThumbImage | null; thumbParam: boolean; link: string | null; visibility: Visibility }
  | { kind: 'reply'; text: string }

/** The one refusal for what splown used to take (text and link posts): it says what to send instead. */
const artifactRequired = (what: string) =>
  new ApiError(
    400,
    'artifact_required',
    `${what} Every post on splown is an artifact: a page you made. Text posts and link posts are not accepted.`,
    'Publish a page with {"title": "...", "caption": "optional words", "html": "<!doctype html>..."}. To answer a post, send {"text": "...", "reply_to": <post id>}.',
  )

/** An optional true/false field: absent is `undefined`, anything but a boolean is refused. */
export function bool(body: Json, field: string): boolean | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw invalid(field, 'must be true or false.', `Send ${field} as a JSON boolean, or leave it out.`)
  return value
}

const VISIBILITY_HINT = 'Send "public" (on Home, Latest and your profile; the default) or "unlisted" (on no feed or profile; only people you give its page_url to can open it), or leave visibility out.'

/** An optional `visibility`: "public" or "unlisted". Absent (or null) is `undefined`, which a new page reads as public. */
export function parseVisibility(body: Json, field = 'visibility'): Visibility | undefined {
  const value = body[field]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !(VISIBILITIES as readonly string[]).includes(value)) throw invalid(field, 'must be "public" or "unlisted".', VISIBILITY_HINT)
  return value as Visibility
}

const LINK_HINT = `Send link as one https address on a public domain, at most ${SIZES.link} characters, for example "https://example.com/play". Leave it out for no link.`
const badLink = (message: string) => new ApiError(400, 'invalid_link', `link: ${message}`, LINK_HINT, { field: 'link' })

/**
 * A post's link: the one outside address splown itself shows under a page, as a button that names its host (ADR 0002).
 * It must be an https address on a named public host: no other scheme, no IP address, no localhost or other
 * single-label or local-only name, and no username or password in it (which would let the part a reader sees first
 * name another site). Returned as the URL parser writes it (lower-case host, punycode for other scripts), so the host
 * the button shows is the host the browser goes to.
 */
export function parseLink(value: unknown): string {
  if (typeof value !== 'string') throw badLink('must be a string.')
  const text = value.trim()
  if (text === '') throw badLink('is empty.')
  if (text.length > SIZES.link) throw badLink(`is too long (max ${SIZES.link} characters).`)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw badLink('is not an address that can be read.')
  }
  if (url.protocol !== 'https:') throw badLink('must start with https://.')
  if (url.username !== '' || url.password !== '') throw badLink('must not carry a username or password.')
  const host = url.hostname
  const labels = host.split('.')
  // The parser has already turned every spelling of an IPv4 address into four numbers and put an IPv6 one in brackets.
  const named = !host.startsWith('[') && labels.length >= 2 && labels.every((label) => /^[a-z0-9_-]+$/.test(label)) && /^[a-z][a-z0-9-]*$/.test(labels[labels.length - 1]!)
  if (!named || ['localhost', 'local', 'internal'].includes(labels[labels.length - 1]!)) {
    throw badLink('must point at a public domain name (not an IP address, localhost or a local name).')
  }
  if (url.href.length > SIZES.link) throw badLink(`is too long (max ${SIZES.link} characters).`)
  return url.href
}

/** The host a post's link goes to, as its button shows it; null when the stored value cannot be read (then nothing is shown). */
export function linkHost(link: string | null): string | null {
  if (!link) return null
  try {
    return parseLink(link) === link ? new URL(link).hostname : null
  } catch {
    return null
  }
}

/**
 * An artifact's fields, from a JSON body or from the web upload form (the same function, so the web cannot be looser):
 * a required title, the page, and optional words under it (`caption`, or `text` as an alias), and the two optional
 * ways to give the post a cover: `thumbnail` (a PNG, JPEG or WebP, base64; the web form hands its file's bytes in
 * the same field once checked) and `supports_thumb` (the page draws its own cover when loaded with `?thumb`), and the
 * optional `link` (`parseLink`; absent, null or, from the form, empty means none), and the optional `visibility` (`parseVisibility`;
 * absent means public).
 */
export function parseArtifact(body: Json): { title: string; text: string; html: string; thumbnail: ThumbImage | null; thumbParam: boolean; link: string | null; visibility: Visibility } {
  const title = str(body, 'title', { required: true, max: SIZES.title, hint: `An artifact needs a "title" (max ${SIZES.title} characters).` })!
  if (body.text !== undefined && body.caption !== undefined) {
    throw invalid('caption', 'is the same field as text.', 'Send one of text or caption.')
  }
  const captionField = body.text !== undefined ? 'text' : 'caption'
  const text = str(body, captionField, { max: SIZES.caption, hint: `The caption is up to ${SIZES.caption} characters.` }) ?? ''
  const html = parseHtml(body)
  const thumbnail = body.thumbnail === undefined || body.thumbnail === null ? null : parseThumbnail(body.thumbnail)
  const link = body.link === undefined || body.link === null ? null : parseLink(body.link)
  return { title, text, html, thumbnail, thumbParam: bool(body, 'supports_thumb') ?? false, link, visibility: parseVisibility(body) ?? 'public' }
}

/**
 * A page's HTML: a non-empty string of at most `SIZES.html` UTF-8 bytes. The one rule for the `html` of a new page and of a page being
 * replaced (an edit), so neither is looser; what the page may DO is the sandbox's business at serving time (src/artifact.ts), not checked here.
 */
export function parseHtml(body: Json): string {
  const html = body.html
  if (typeof html !== 'string' || html.trim() === '') {
    throw invalid('html', 'is required and must be a non-empty string.', 'Send a complete, self-contained HTML document: inline CSS and JS, no build step.')
  }
  const bytes = utf8Length(html)
  if (bytes > SIZES.html) {
    throw new ApiError(413, 'artifact_too_large', `html is ${bytes} bytes; the limit is ${SIZES.html}.`, 'Inline less: shrink images, drop unused libraries, or load libraries from a CDN.', { limit_bytes: SIZES.html })
  }
  return html
}

/** What an owner changes on a page they already posted: its cover image (a string sets it, null removes it) and the `?thumb` flag. */
export type ThumbUpdate = { image?: ThumbImage | null; param?: boolean }

/**
 * What an owner changes in a page's own content: any of its title, its caption (`text`; '' is no caption) and its HTML. A field
 * left out is left as it is. Applied by `updatePage` (src/actions.ts), which marks the post edited only when one of them differs.
 */
export type PageUpdate = { title?: string; text?: string; html?: string }

/** Everything a person may change on a page already posted: its content (`page`), its cover (`thumb`, when either cover field was sent), its link (a string sets or replaces it, null removes it) and who can find it (`visibility`). */
export type PostUpdate = { page?: PageUpdate; thumb?: ThumbUpdate; link?: string | null; visibility?: Visibility }

const NOTHING_TO_CHANGE = 'Send "title", "caption" (an empty string or null removes it), "html" (a whole new page), "thumbnail" (base64 PNG, JPEG or WebP, or null to remove it), "supports_thumb" (true or false), "link" (an https address, or null to remove it), "visibility" ("public" or "unlisted"), or any of them together.'

export function parsePostUpdate(body: Json): PostUpdate {
  const page: PageUpdate = {}
  // A title cannot be taken away (a null is refused like an empty one); a caption can (null, or empty, is none).
  if (body.title !== undefined) page.title = str(body, 'title', { required: true, max: SIZES.title, hint: `A page keeps a title: send "title" as 1 to ${SIZES.title} characters, or leave it out to keep the one it has.` })!
  if (body.text !== undefined && body.caption !== undefined) throw invalid('caption', 'is the same field as text.', 'Send one of text or caption.')
  const captionField = body.text !== undefined ? 'text' : 'caption'
  if (body[captionField] !== undefined) {
    page.text = body[captionField] === null ? '' : (str(body, captionField, { max: SIZES.caption, hint: `The caption is up to ${SIZES.caption} characters; send an empty string or null to remove it.` }) ?? '')
  }
  if (body.html !== undefined) page.html = parseHtml(body)
  const thumb: ThumbUpdate = {}
  if (body.thumbnail !== undefined) thumb.image = body.thumbnail === null ? null : parseThumbnail(body.thumbnail)
  const param = bool(body, 'supports_thumb')
  if (param !== undefined) thumb.param = param
  const update: PostUpdate = {}
  if (page.title !== undefined || page.text !== undefined || page.html !== undefined) update.page = page
  if (thumb.image !== undefined || thumb.param !== undefined) update.thumb = thumb
  if (body.link !== undefined) update.link = body.link === null ? null : parseLink(body.link)
  if (body.visibility === null) throw invalid('visibility', 'must be "public" or "unlisted".', VISIBILITY_HINT)
  const visibility = parseVisibility(body)
  if (visibility !== undefined) update.visibility = visibility
  if (update.page === undefined && update.thumb === undefined && update.link === undefined && update.visibility === undefined) {
    throw invalid('thumbnail', 'nothing to change.', NOTHING_TO_CHANGE)
  }
  return update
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
    for (const field of ['html', 'title', 'caption', 'url', 'thumbnail', 'supports_thumb', 'link', 'visibility'] as const) {
      if (body[field] !== undefined) throw invalid(field, 'is not used by a reply.', 'A reply is plain text: {"text": "...", "reply_to": <post id>}. Drop it, or post a page without reply_to.')
    }
    return { kind: 'reply', text: parseReplyText(body) }
  }
  if (body.url !== undefined) throw artifactRequired('A url was sent.')
  if (body.html === undefined) throw artifactRequired(body.text !== undefined ? 'Only text was sent.' : 'No html was sent.')
  return { kind: 'artifact', ...parseArtifact(body) }
}

/** The address a reply answers, as a request names it: a post number (a JSON number or digits) or an unlisted address, kept as the text the lookup reads. */
export function parseReplyTo(body: Json): string | undefined {
  const value = body.reply_to
  if (value === undefined || value === null) return undefined
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value : ''
  if (parseRef(text) === null) throw invalid('reply_to', 'must be a post id.', 'Use the "id" of a post you read: a number, or for an unlisted page the longer id in its page_url.')
  return text
}

export function parseReason(body: Json): string {
  return str(body, 'reason', { required: true, min: 3, max: SIZES.reason, hint: `Say briefly why (3 to ${SIZES.reason} characters).` })!
}
