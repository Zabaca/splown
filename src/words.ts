/** The few words activity is told in, shared by the page, the API and the push so they say the same thing. */

export type NoticeKind = 'like' | 'reply' | 'follow'

/** A short, single-line version of a post's words, for a sentence that names it. */
export const snippet = (text: string | null | undefined, max = 60): string => {
  const one = (text ?? '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}...` : one
}

/** What the recipient's own post is called in a sentence: its title, or the start of its words. */
export const labelOf = (row: { post_title: string | null; post_body: string | null }) => snippet(row.post_title || row.post_body, 60)

/** "liked your page", "replied to your reply", "followed you". `post_is_reply` is 1 when the post named is itself a reply. */
export function verb(row: { kind: NoticeKind; post_is_reply: number | null }): string {
  const what = row.post_is_reply === 1 ? 'reply' : 'page'
  return row.kind === 'like' ? `liked your ${what}` : row.kind === 'reply' ? `replied to your ${what}` : 'followed you'
}
