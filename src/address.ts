/**
 * A post's address (docs/adr/0018). A public post is at its number, `/p/12`. An unlisted post is at its unlisted address, `/p/` and
 * 22 random characters, and nowhere else: its number opens nothing, for anyone, on either door. A reply under an unlisted page is
 * unlisted with it and has an unlisted address of its own.
 *
 * Two functions are the whole of it, and nothing else may build or read an address by hand:
 *   - `postAddress` writes it: every link, form action, frame `src`, cover URL, `page_url`, `raw_url`, `id` and `reply_to` in the
 *     API and MCP, every mail and push path. A place that writes `post.id` into a URL leaks only for an unlisted post, so it never
 *     shows up on a public one (test/unlisted.test.ts looks for the number in everything an unlisted page shows).
 *   - `parseRef` and `refClause` read it: a path segment or a field becomes a number or a key, and the clause finds the post. A
 *     number finds a public post only; a key finds the post holding it, whatever its visibility, so the address of a page made
 *     public keeps working. A number that belongs to an unlisted post therefore answers exactly as a number that never existed.
 * Everything after the lookup uses the integer id, so standing, notifications, reading, totals and moderation keep their columns.
 */
import { b64url } from './base64url'

export type Visibility = 'public' | 'unlisted'
export const VISIBILITIES: readonly Visibility[] = ['public', 'unlisted']

/** What a path or a field names: a post number, or the random part of an unlisted address. */
export type Ref = { id: number } | { key: string }

const NUMBER = /^\d{1,15}$/
/** 128 bits as unpadded base64url. Never mistaken for a number: those are 1 to 15 digits, this is exactly 22 characters. */
const KEY = /^[A-Za-z0-9_-]{22}$/

export function parseRef(raw: string): Ref | null {
  if (NUMBER.test(raw)) return Number(raw) >= 1 ? { id: Number(raw) } : null
  return KEY.test(raw) ? { key: raw } : null
}

/** Whether `raw` has the shape of an address at all (a number or an unlisted address), before anything is looked up. */
export const isAddress = (raw: string): boolean => parseRef(raw) !== null

/** The random part of a new unlisted address: 128 bits from the Worker's CSPRNG, written as 22 base64url characters. */
export const newUnlistedKey = (): string => b64url(crypto.getRandomValues(new Uint8Array(16)))

type Addressed = { id: number; visibility: Visibility; unlisted_key: string | null }

/** The address of a post, as it goes in a URL: its unlisted address when it is unlisted, its number otherwise. */
export function postAddress(post: Addressed): string {
  if (post.visibility !== 'unlisted') return String(post.id)
  // An unlisted post always has its key (every statement that sets one sets both). Never fall back to the number: that is the leak.
  if (!post.unlisted_key) throw new Error(`post ${post.id} is unlisted and has no unlisted address`)
  return post.unlisted_key
}

/** The address as the API gives it in `id` and `reply_to`: a number for a public post, the unlisted address (a string) for an unlisted one. */
export const addressValue = (address: string): number | string => (NUMBER.test(address) ? Number(address) : address)

/**
 * The address of a reply's parent, from the reply's own row, or null when there is none to give: a reply is unlisted exactly when its
 * parent is, but a change in flight can leave them apart for a moment (or for good, past `setVisibility`'s passes). A public reply under
 * an unlisted parent must not name the parent's address (the reply is open to anyone), so it names none; an unlisted reply under a public
 * parent names the number, which is public anyway.
 */
export const parentAddress = (row: { reply_to: number | null; visibility: Visibility; parent_visibility: Visibility | null; parent_key: string | null }): string | null => {
  if (row.reply_to === null) return null
  if (row.parent_visibility === 'unlisted') return row.visibility === 'unlisted' ? row.parent_key : null
  return String(row.reply_to)
}

/** Whether `postAddress` can write this post's address: false for the one state the code never writes, an unlisted post with no key. */
export const hasAddress = (post: { visibility: Visibility; unlisted_key: string | null }): boolean => post.visibility !== 'unlisted' || !!post.unlisted_key

/**
 * For a LIST (a person's posts, notices): the rows whose address can be written. A row in the state `postAddress` throws for is left out
 * and logged, never given the number, so one bad row costs that row and not the whole page (a throw stays right for a single post: its
 * page has nothing else to show and an error is how it gets noticed). `of` names the address-bearing part of a row.
 */
export function addressable<T>(rows: T[], where: string, of: (row: T) => { id: number | null; visibility: Visibility | null; unlisted_key: string | null }[]): T[] {
  return rows.filter((row) => {
    const bad = of(row).find((p) => p.id !== null && !hasAddress({ visibility: p.visibility ?? 'public', unlisted_key: p.unlisted_key }))
    if (bad) console.error(`[splown] ${where}: post ${bad.id} is unlisted with no unlisted address; left out of the list`)
    return !bad
  })
}

/** Whether a post page and everything under it is kept off search engines, away from measuring and out of referrers. */
export const isUnlisted = (post: { visibility: Visibility }): boolean => post.visibility === 'unlisted'

/** The WHERE that finds the post a `Ref` names, over `posts p`: `n` is the parameter's index. A number finds a public post only. */
export function refClause(ref: Ref, n: number): { sql: string; arg: number | string } {
  return 'id' in ref ? { sql: `p.id = ?${n} AND p.visibility = 'public'`, arg: ref.id } : { sql: `p.unlisted_key = ?${n}`, arg: ref.key }
}

/** The address of the page a notice or a push is about (its person's own page, joined as `post_id`, `post_visibility`, `post_key`), or null for a follow. */
export const noticePostAddress = (row: { post_id: number | null; post_visibility: Visibility | null; post_key: string | null }): string | null =>
  row.post_id === null ? null : postAddress({ id: row.post_id, visibility: row.post_visibility ?? 'public', unlisted_key: row.post_key })
