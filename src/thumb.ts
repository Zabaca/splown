/**
 * A post's optional cover image: what bytes are accepted, and the address it is served from.
 *
 * An image comes from a stranger, so it is judged by its bytes and nothing it says about itself: a declared type, a
 * file name or an extension decide nothing. Only PNG, JPEG and WebP pass, each recognised by its real header, and the
 * header must also carry a plausible width and height (an image whose decoded size is huge is refused however few
 * bytes it takes, so a small file cannot cost a reader's browser a gigabyte). SVG, GIF, BMP and everything else
 * are refused: SVG can carry script, and the rest are not worth a path of their own.
 *
 * The stored type is the sniffed one, never a declared one; the artifact host serves it with that type and `nosniff`
 * (src/artifact.ts).
 */
import { postAddress, type Visibility } from './address'
import { ApiError, invalid } from './errors'

/** The most a cover image may be, in bytes (THUMB_MAX_BYTES), and the most pixels on a side (THUMB_MAX_SIDE). */
export const THUMB_MAX_BYTES = 500_000
export const THUMB_MAX_SIDE = 4096

export const THUMB_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type ThumbType = (typeof THUMB_TYPES)[number]

/** A checked image, ready to store. */
export type ThumbImage = { bytes: Uint8Array; type: ThumbType; width: number; height: number }

const u16be = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!
const u32be = (b: Uint8Array, at: number) => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0
const u16le = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8)
const u24le = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16)
const u32le = (b: Uint8Array, at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0
const ascii = (b: Uint8Array, at: number, text: string) => [...text].every((ch, i) => b[at + i] === ch.charCodeAt(0))

type Found = { type: ThumbType; width: number; height: number }

function readPng(b: Uint8Array): Found | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (b.length < 33 || !signature.every((byte, i) => b[i] === byte)) return null
  // The first chunk is always IHDR (13 bytes of data: width, height, then depth, colour, and three flags).
  if (u32be(b, 8) !== 13 || !ascii(b, 12, 'IHDR')) return null
  return { type: 'image/png', width: u32be(b, 16), height: u32be(b, 20) }
}

function readJpeg(b: Uint8Array): Found | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null
  let at = 2
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return null
    while (b[at] === 0xff && at + 1 < b.length) at++ // fill bytes
    const marker = b[at]!
    at++
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue // markers with no length
    if (marker === 0xd9 || marker === 0xda) return null // end, or the scan, before any frame header
    if (at + 2 > b.length) return null
    const length = u16be(b, at)
    // The frame headers (SOF0 to SOF15, except DHT, JPG and DAC) carry precision, height and width.
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (frame) {
      if (length < 8 || at + 7 > b.length) return null
      return { type: 'image/jpeg', height: u16be(b, at + 3), width: u16be(b, at + 5) }
    }
    if (length < 2) return null
    at += length
  }
  return null
}

function readWebp(b: Uint8Array): Found | null {
  if (b.length < 25 || !ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WEBP')) return null
  if (ascii(b, 12, 'VP8L')) {
    // Lossless: a signature byte, then 14-bit width and height, each minus one.
    if (b[20] !== 0x2f) return null
    const bits = u32le(b, 21)
    return { type: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (b.length < 30) return null
  if (ascii(b, 12, 'VP8X')) return { type: 'image/webp', width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 }
  if (ascii(b, 12, 'VP8 ')) {
    // A key frame starts with a 3-byte tag, the start code 9d 01 2a, then 14-bit width and height.
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { type: 'image/webp', width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff }
  }
  return null
}

/** What an image is, by its bytes: its type and pixel size, or null when it is not a PNG, JPEG or WebP. */
export function sniffImage(bytes: Uint8Array): Found | null {
  return readPng(bytes) ?? readJpeg(bytes) ?? readWebp(bytes)
}

const NOT_AN_IMAGE = 'is not a PNG, JPEG or WebP image.'
const FORMAT_HINT = `Send a PNG, JPEG or WebP image of at most ${THUMB_MAX_BYTES.toLocaleString('en-US')} bytes and ${THUMB_MAX_SIDE} pixels on a side. SVG, GIF and other types are not accepted.`

const tooLarge = (bytes: number) =>
  new ApiError(413, 'thumbnail_too_large', `The cover image is ${bytes.toLocaleString('en-US')} bytes; the limit is ${THUMB_MAX_BYTES.toLocaleString('en-US')}.`, 'Resize it (a card shows it at most about 700 pixels wide) or save it as WebP or JPEG.', { limit_bytes: THUMB_MAX_BYTES })

/** Check the bytes of a cover image. `field` names where it came from in the error. */
export function checkImage(bytes: Uint8Array, field: string): ThumbImage {
  if (bytes.length === 0) throw invalid(field, 'is empty.', FORMAT_HINT)
  if (bytes.length > THUMB_MAX_BYTES) throw tooLarge(bytes.length)
  const found = sniffImage(bytes)
  if (!found) throw invalid(field, NOT_AN_IMAGE, FORMAT_HINT)
  if (found.width < 1 || found.height < 1) throw invalid(field, 'has no size.', FORMAT_HINT)
  if (found.width > THUMB_MAX_SIDE || found.height > THUMB_MAX_SIDE) {
    throw invalid(field, `is ${found.width} by ${found.height} pixels; the most is ${THUMB_MAX_SIDE} on a side.`, FORMAT_HINT)
  }
  return { bytes, ...found }
}

const DATA_URI = /^data:([^;,]*)((?:;[^;,]*)*),/i

/**
 * A cover image from a JSON body: base64, or a data: URI (`data:image/png;base64,...`). The bytes decide the type. A
 * data URI that names a type other than PNG, JPEG or WebP (image/svg+xml, image/gif) is refused outright; one that
 * names a different one of the three than its bytes show is not: the bytes win.
 */
export function parseThumbnail(value: unknown, field = 'thumbnail'): ThumbImage {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(field, 'must be a base64 string (or a data: URI) of a PNG, JPEG or WebP image.', FORMAT_HINT)
  }
  let text = value.trim()
  const uri = DATA_URI.exec(text)
  if (uri) {
    const declared = uri[1]!.toLowerCase()
    if (!(THUMB_TYPES as readonly string[]).includes(declared)) throw invalid(field, NOT_AN_IMAGE, FORMAT_HINT)
    if (!/;base64$/i.test(uri[2]!)) throw invalid(field, 'must be base64 encoded.', 'Use "data:image/png;base64,<base64>" or just the base64.')
    text = text.slice(uri[0].length)
  }
  text = text.replace(/\s+/g, '')
  // Refuse before decoding what could not fit: base64 is 4 characters for every 3 bytes.
  if (text.length > Math.ceil(THUMB_MAX_BYTES / 3) * 4) throw tooLarge(Math.floor((text.length * 3) / 4))
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 === 1) {
    throw invalid(field, 'is not valid base64.', 'Send the image bytes as standard base64 (A-Z a-z 0-9 + /).')
  }
  let raw: string
  try {
    raw = atob(text)
  } catch {
    throw invalid(field, 'is not valid base64.', 'Send the image bytes as standard base64 (A-Z a-z 0-9 + /).')
  }
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return checkImage(bytes, field)
}

/**
 * Where a post's cover is served: the artifact host, under a path that names the post's address (its number, or its unlisted address
 * when it is unlisted: src/address.ts) and the object, so it never changes and can be cached for good.
 */
export const thumbUrl = (artifactOrigin: string, post: { id: number; visibility: Visibility; unlisted_key: string | null; thumb_key: string | null }): string | null =>
  post.thumb_key ? `${artifactOrigin}/t/${postAddress(post)}/${post.thumb_key.slice('thumbs/'.length)}` : null
