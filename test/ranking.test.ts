// The two pure functions Home is ordered by (src/ranking.ts): the same code the Worker runs, with no database.
import { describe, expect, test } from 'bun:test'
import { HOUR, isShowingMark, rankHome, standingOf, WEIGHTS, type Candidate, type Reader } from '../src/ranking'

const T = 500_000 * HOUR
const base = { createdAt: T, likes: 0, replies: 0, cover: false, first: false, shown: 0, opened: 0 }

describe('standing: one number per page, in hours', () => {
  test.each([
    ['a bare page is its posting hour', {}, 0],
    ['one like is half a day', { likes: 1 }, 12],
    ['each doubling adds the same: three likes are a day', { likes: 3 }, 24],
    ['seven likes are a day and a half', { likes: 7 }, 36],
    ['a reply is worth two likes', { replies: 1 }, 19.02],
    ['a cover is worth one like', { cover: true }, 12],
    ['a cover on a liked page adds less', { likes: 3, cover: true }, 27.863],
    ['a first page starts half a day up', { first: true }, 12],
    ['the open rate does not count before 50 showings', { shown: 49, opened: 49 }, 0],
    ['at the base rate it adds nothing', { shown: 50, opened: 5 }, 0],
    ['a page people open rises, to a day at most', { shown: 100, opened: 60 }, 24],
    ['a page nobody opens sinks, by half a day at most', { shown: 200, opened: 0 }, -12],
    ['twice the base rate is half a day', { shown: 50, opened: 10 }, 12],
  ] as const)('%s', (_name, change, lift) => {
    expect(standingOf({ ...base, ...change })).toBeCloseTo(T / HOUR + lift, 2)
  })

  test('a newer page starts higher by exactly the hours between them', () => {
    expect(standingOf({ ...base, createdAt: T + 5 * HOUR }) - standingOf(base)).toBeCloseTo(5, 5)
  })

  test('the open rate is taken in again at 50 showings and at each doubling of them', () => {
    expect([1, 49, 50, 51, 99, 100, 150, 200, 300, 400, 800].filter(isShowingMark)).toEqual([50, 100, 200, 400, 800])
  })
})

const page = (id: number, authorId: number, standing: number, shown = 50): Candidate => ({ id, authorId, standing, shown })
const reader = (id: number, r: Partial<Reader> = {}): Reader => ({ id, followed: new Set(), likedAuthors: new Set(), friendLiked: new Set(), liked: new Set(), record: new Map(), ...r })

describe('the order of Home', () => {
  test('pages go by standing, and a tie goes to the newer page', () => {
    expect(rankHome([page(1, 1, 10), page(2, 2, 30), page(3, 3, 20), page(4, 4, 20)])).toEqual([2, 4, 3, 1])
  })

  test('each further page of one person loses half a day, so other people come between', () => {
    // Person 1 posted three pages an hour apart; persons 2 and 3 posted earlier the same day.
    const window = [page(1, 1, 100), page(2, 1, 101), page(3, 1, 102), page(4, 2, 95), page(5, 3, 85)]
    expect(rankHome(window)).toEqual([3, 4, 2, 5, 1])
  })

  test('two pages of one person never sit side by side while someone else has a page left', () => {
    const window = [page(1, 1, 1000), page(2, 1, 999), page(3, 1, 998), page(4, 2, 10), page(5, 3, 5)]
    expect(rankHome(window)).toEqual([1, 4, 2, 5, 3])
  })

  test("today's shape: 18 pages from one person in nine hours among 5 people leaves all five on the first screen", () => {
    const window: Candidate[] = []
    for (let i = 0; i < 18; i++) window.push(page(100 + i, 1, 1000 + i * 0.5))
    window.push(page(1, 2, 900), page(2, 3, 880), page(3, 3, 700), page(4, 4, 950), page(5, 5, 990))
    const authorOf = new Map(window.map((p) => [p.id, p.authorId]))
    const first = rankHome(window).slice(0, 12)
    expect(new Set(first.map((id) => authorOf.get(id))).size).toBe(5)
    expect([1, 2, 3, 4, 5].every((id) => first.includes(id))).toBe(true)
    for (let i = 1; i < 10; i++) expect(authorOf.get(first[i]!)).not.toBe(authorOf.get(first[i - 1]!))
    // The busy person's newest page still leads.
    expect(first[0]).toBe(117)
    expect(rankHome(window)).toHaveLength(23)
  })

  test('every sixth place goes to a page still being introduced: the least shown (in tens) first, then the oldest', () => {
    const window: Candidate[] = []
    for (let i = 1; i <= 14; i++) window.push(page(i, i, 1000 - i))
    window.push(page(50, 50, 10, 13), page(51, 51, 5, 9), page(52, 52, 20, 0))
    const order = rankHome(window)
    expect(order.slice(0, 5)).toEqual([1, 2, 3, 4, 5])
    expect(order[5]).toBe(51)
    expect(order[11]).toBe(52)
    expect(order.indexOf(50)).toBeGreaterThan(11)
    expect(order).toHaveLength(17)
    expect(new Set(order).size).toBe(17)
  })

  test('with every page introduced the slot changes nothing', () => {
    const window = Array.from({ length: 13 }, (_, i) => page(i + 1, i + 1, 100 - i))
    expect(rankHome(window)).toEqual(window.map((p) => p.id))
  })
})

describe('the order of Home for one person', () => {
  const window = [page(1, 1, 100), page(2, 2, 90), page(3, 3, 80), page(4, 4, 70)]

  test('a reader splown knows nothing about gets the order everyone gets', () => {
    expect(rankHome(window, reader(9))).toEqual(rankHome(window))
    expect(rankHome(window, null)).toEqual([1, 2, 3, 4])
  })

  test('a page by someone they follow is lifted by a day', () => {
    expect(rankHome(window, reader(9, { followed: new Set([3]) }))).toEqual([3, 1, 2, 4])
  })

  test('a page by someone whose page they liked is lifted by half a day', () => {
    expect(rankHome(window, reader(9, { likedAuthors: new Set([2]) }))).toEqual([2, 1, 3, 4])
    // Following already says it: the two do not add up.
    expect(WEIGHTS.followed).toBeGreaterThan(WEIGHTS.likedAuthor)
  })

  test('a page someone they follow liked this week is lifted a little', () => {
    const close = [page(1, 1, 100), page(2, 2, 96), page(3, 3, 80)]
    expect(rankHome(close, reader(9, { friendLiked: new Set([2]) }))).toEqual([2, 1, 3])
  })

  test('a page they liked already drops by a day', () => {
    expect(rankHome(window, reader(9, { liked: new Set([1]) }))).toEqual([2, 3, 1, 4])
  })

  test('a page they opened goes behind everything from the same week', () => {
    expect(rankHome(window, reader(9, { record: new Map([[1, { shown: 1, opened: true }]]) }))).toEqual([2, 3, 4, 1])
  })

  test('a page shown to them three times without an open sinks, and twice does nothing', () => {
    expect(rankHome(window, reader(9, { record: new Map([[1, { shown: 2, opened: false }]]) }))).toEqual([1, 2, 3, 4])
    expect(rankHome(window, reader(9, { record: new Map([[1, { shown: 3, opened: false }]]) }))).toEqual([2, 3, 1, 4])
    expect(rankHome(window, reader(9, { record: new Map([[1, { shown: 9, opened: false }]]) }))).toEqual([2, 3, 4, 1])
  })

  test('a page they opened is not moved up to keep one person\'s pages apart', () => {
    const busy = [page(1, 1, 1000), page(2, 1, 999), page(3, 1, 998), page(4, 2, 990), page(5, 3, 980)]
    expect(rankHome(busy, reader(9))).toEqual([1, 4, 2, 5, 3])
    expect(rankHome(busy, reader(9, { record: new Map([[4, { shown: 1, opened: true }]]) }))).toEqual([1, 5, 2, 3, 4])
  })

  test('their own pages get no lift and no penalty', () => {
    const me = reader(1, { followed: new Set([1]), liked: new Set([1]), record: new Map([[1, { shown: 9, opened: true }]]) })
    expect(rankHome(window, me)).toEqual([1, 2, 3, 4])
  })

  test('the introduction slot never holds their own page or one they opened, liked or passed over', () => {
    const many: Candidate[] = []
    for (let i = 1; i <= 8; i++) many.push(page(i, i, 1000 - i))
    many.push(page(20, 20, 5, 0), page(21, 21, 4, 0), page(22, 9, 3, 0), page(23, 23, 2, 0), page(24, 24, 1, 1))
    const me = reader(9, { liked: new Set([21]), record: new Map([[20, { shown: 0, opened: true }], [23, { shown: 3, opened: false }]]) })
    expect(rankHome(many, me)[5]).toBe(24)
    expect(rankHome(many)[5]).toBe(20)
  })
})
