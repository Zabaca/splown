/**
 * How Home is ordered: two pure functions and the weights they share (docs/adr/0012). Nothing here reads a database,
 * so the tests call exactly what the Worker runs.
 *
 *   - `standingOf` is a page's place for everyone, in hours: the hour it was posted plus its lifts. It is stored on the
 *     page and recomputed from live counts whenever one of them changes (src/standing.ts), never at read.
 *   - `rankHome` orders one screen's window at read: the standings, what the reader follows, liked and has already been
 *     shown, one person's pages spread apart, and every sixth place kept for a page still being introduced.
 *
 * Everything is in hours because the posting hour is part of the number: a newer page starts higher by itself, a lift
 * is "worth this many hours of being newer", and nothing has to decay on a timer.
 */

export const HOUR = 3_600_000

/** How many of the highest standings Home ranks; Home is this deep and then points to Latest. */
export const WINDOW = 200

/** The starting weights, all in one place. Hours unless the name says otherwise. */
export const WEIGHTS = {
  /** Each doubling of (likes + replyPoints * replies + coverPoints) lifts a page this much, so one like is half a day. */
  perDoubling: 12,
  replyPoints: 2,
  coverPoints: 1,
  /** A person's first page. */
  firstPage: 12,
  /** A person's second page in the window loses this, the third twice this, and so on. */
  spread: 12,
  /** For the reader: a page by someone they follow, by someone whose page they liked, liked this week by someone they follow, already liked by them. */
  followed: 24,
  likedAuthor: 12,
  friendLiked: 6,
  alreadyLiked: -24,
  /** A page the reader opened leaves their first screens. */
  opened: -168,
  /** From this many showings without an open, a page sinks by `passedOver` per showing, down to `passedOverFloor`. */
  passedOverFrom: 3,
  passedOver: -24,
  passedOverFloor: -96,
  /** A page is being introduced until it has been shown this often; only past it does its open rate count. */
  introShowings: 50,
  /** One place in this many is kept for a page being introduced. */
  introEvery: 6,
  /** Open rate (opens per showing) at which nothing is added; each 0.1 above or below is worth 12 hours, within the two bounds. */
  openRateBase: 0.1,
  openRatePerWhole: 120,
  openRateFloor: -12,
  openRateCeiling: 24,
} as const

export type StandingInput = {
  /** When the page was posted, in milliseconds. */
  createdAt: number
  /** Likes and visible replies by other people who have confirmed an address. */
  likes: number
  replies: number
  cover: boolean
  /** The person's first page. */
  first: boolean
  /** How often Home showed it and how often it was opened from Home. */
  shown: number
  opened: number
}

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))

export function standingOf(p: StandingInput): number {
  const W = WEIGHTS
  const points = Math.max(0, p.likes) + W.replyPoints * Math.max(0, p.replies) + (p.cover ? W.coverPoints : 0)
  let hours = p.createdAt / HOUR + W.perDoubling * Math.log2(1 + points)
  if (p.first) hours += W.firstPage
  if (p.shown >= W.introShowings) {
    const rate = Math.min(1, p.opened / p.shown)
    hours += clamp((rate - W.openRateBase) * W.openRatePerWhole, W.openRateFloor, W.openRateCeiling)
  }
  return Math.round(hours * 1000) / 1000
}

/** Whether a count of showings is one at which the open rate is taken into the standing again: 50, 100, 200, 400 and so on. */
export function isShowingMark(shown: number): boolean {
  const q = shown / WEIGHTS.introShowings
  return Number.isInteger(q) && q >= 1 && (q & (q - 1)) === 0
}

/** Showings are compared in steps of this many when pages being introduced take their turn. */
const INTRO_STEP = 10

export type Candidate = {
  id: number
  authorId: number
  standing: number
  /** How often Home has shown the page to anyone. */
  shown: number
}

/** What splown knows about the signed-in reader. A visitor has none. */
export type Reader = {
  id: number
  /** People the reader follows. */
  followed: ReadonlySet<number>
  /** People whose pages the reader liked. */
  likedAuthors: ReadonlySet<number>
  /** Pages liked in the last week by people the reader follows. */
  friendLiked: ReadonlySet<number>
  /** Pages the reader liked. */
  liked: ReadonlySet<number>
  /** The reader's reading record for pages in the window. */
  record: ReadonlyMap<number, { shown: number; opened: boolean }>
}

function scoreFor(p: Candidate, reader: Reader | null | undefined): number {
  const W = WEIGHTS
  let score = p.standing
  // A person's own pages get no lift and no penalty.
  if (!reader || p.authorId === reader.id) return score
  if (reader.followed.has(p.authorId)) score += W.followed
  else if (reader.likedAuthors.has(p.authorId)) score += W.likedAuthor
  if (reader.friendLiked.has(p.id)) score += W.friendLiked
  if (reader.liked.has(p.id)) score += W.alreadyLiked
  const seen = reader.record.get(p.id)
  if (seen?.opened) score += W.opened
  else if (seen && seen.shown >= W.passedOverFrom) score += Math.max(W.passedOverFloor, W.passedOver * (seen.shown - W.passedOverFrom + 1))
  return score
}

/**
 * The window in Home order, as page ids. With no reader it is the same for everyone.
 *
 * Three steps: score every page; lower each further page of one person (so other people's pages come between); then
 * lay the list out, keeping every sixth place for a page still being introduced and never putting two pages of one
 * person side by side while another person's page is left to go between them. The pages being introduced take their
 * turn fewest showings first, counted in tens and then oldest first, so that sending one screen does not reorder
 * the next.
 */
export function rankHome(window: Candidate[], reader?: Reader | null): number[] {
  const W = WEIGHTS
  const byScore = (a: { score: number; p: Candidate }, b: { score: number; p: Candidate }) => b.score - a.score || b.p.id - a.p.id
  const seenIds = new Set<number>()
  const scored = window.filter((p) => !seenIds.has(p.id) && seenIds.add(p.id)).map((p) => ({ p, score: scoreFor(p, reader) }))
  scored.sort(byScore)
  const perAuthor = new Map<number, number>()
  for (const s of scored) {
    const before = perAuthor.get(s.p.authorId) ?? 0
    s.score -= W.spread * before
    perAuthor.set(s.p.authorId, before + 1)
  }
  scored.sort(byScore)

  const main = scored.map((s) => s.p)
  // Being introduced: not yet shown 50 times, and for a reader not their own page, not opened, liked or passed over by them.
  const intro = main
    .filter((p) => {
      if (p.shown >= W.introShowings) return false
      if (!reader) return true
      const seen = reader.record.get(p.id)
      return p.authorId !== reader.id && !reader.liked.has(p.id) && !seen?.opened && (seen?.shown ?? 0) < W.passedOverFrom
    })
    .sort((a, b) => Math.floor(a.shown / INTRO_STEP) - Math.floor(b.shown / INTRO_STEP) || a.id - b.id)

  // A page the reader opened or passed over waits for its own turn: it is never moved up to sit between two others.
  const held = new Set<number>()
  if (reader) {
    for (const [id, seen] of reader.record) if (seen.opened || seen.shown >= W.passedOverFrom) held.add(id)
  }
  const placed = new Set<number>()
  const out: number[] = []
  let previousAuthor: number | null = null
  const take = (pool: Candidate[]): Candidate | null => {
    let first: Candidate | null = null
    for (const p of pool) {
      if (placed.has(p.id)) continue
      if (first === null) {
        if (p.authorId !== previousAuthor) return p
        first = p
      } else if (p.authorId !== previousAuthor && !held.has(p.id)) return p
    }
    return first
  }
  while (out.length < main.length) {
    const slot = out.length % W.introEvery === W.introEvery - 1
    const next = (slot ? take(intro) : null) ?? take(main)
    if (!next) break
    placed.add(next.id)
    out.push(next.id)
    previousAuthor = next.authorId
  }
  return out
}
