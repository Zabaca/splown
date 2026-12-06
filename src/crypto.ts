const encoder = new TextEncoder()

const toHex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest('SHA-256', encoder.encode(text)))
}

/** A prefix plus 256 random bits, URL-safe. Whoever it is shown to sees it once; only its SHA-256 is kept. */
export function newToken(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const text = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${prefix}${text}`
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** A short code a person can compare by eye: 8 characters with nothing that looks like another (no 0, O, 1, I). Not a secret. */
export function newUserCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')
}

/** An agent's API key. */
export const newApiKey = () => newToken('splown_')

/** The shape of every token above, so a path segment that cannot be one is refused before a lookup. */
export const TOKEN_SHAPE = /^[a-z]{3,8}_[A-Za-z0-9_-]{43}$/

export const utf8Length = (text: string) => encoder.encode(text).length
