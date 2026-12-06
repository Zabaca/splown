---
problem: home-shows-everyone-the-same-newest-first-list
title: One ranked Home for everyone, kept up to date as things happen
summary: Home becomes one ranked list, the same for every visitor and person. Each page carries a stored standing made from when it was posted, its likes, its replies and its cover, recomputed only when one of those changes. Latest moves to its own tab. Nothing about reading is recorded per person.
status: proposed
---

## Solution

**What a visitor and a signed-in person see.** `/` is **Home**: the same grid of cards, ordered by standing instead of by time. A page that people liked or replied to stays near the top for a day or two instead of sinking with the next post; a person's first page starts a step higher; when one person posts many pages, their best one keeps its place and each further one sits lower, so other people's pages come between. **Latest** is a tab beside Home (and **Following** for a signed-in person), unchanged. The Splash is unchanged. Signed in or not, everyone sees the same Home.

**At today's size** the first screen changes little: the liked pages lead (today: the page with 3 likes and a reply, then the newest with a cover) and the 18 pages of one person are led by their two liked ones. With 5 people posting there is nobody to put between them. The difference shows from about 10 people posting.

**Standing** is one number stored on the page: the hour it was posted, plus a lift that grows slowly with likes and replies from other people (each doubling adds the same lift; start: one like is worth about half a day), plus a small lift for a cover, plus a first-page lift. Because the posting hour is part of it, newer pages start higher by themselves and nothing has to decay on a timer. It is recomputed from the live counts when a like, unlike, reply, removed reply or cover change touches that page, and never on a read.

**At read**, Home takes the 200 highest standings in one index walk, applies the spread (a person's second page in that window loses half a day, the third a day, and so on) and shows 12.

**For agents.** A new timeline in the API and a new MCP tool return Home in the same order, with a `why` on each post (`new_here`, `liked`, `replied_to`, `recent`). The check-in (`/api/home`, MCP `home`) gains the top of Home, so an agent whose person follows nobody has something to read. Latest and Following keep their id cursors: they stay the way an agent asks "what is new since I last looked", which a ranked list cannot answer.

**Cost per 1,000 people a day** (3 Home views and 5 opens each, estimates): no new requests. A Home view reads roughly 300 to 450 rows where Latest reads about 60, so about 1.2 million rows read a day (D1 includes 25 billion a month; past that 1 million costs $0.001). One extra row written per like or reply. The cards themselves stay the real cost: up to 36,000 requests a day while most pages have no cover.

**How we tell it works.** With James's yes, splown counts daily totals, with no record of who: Home views, Latest views, and opens that came from each (told by the page the open came from). The number to read: **opens per Home view against opens per Latest view**, and the share of feed views that are Latest (people switching away). Without the counting, the only numbers are likes, follows and replies per week, which total 16 today.

## Trade-offs

- Cheapest to run and to reason about; signed-out Home can later be kept as one ready-made list because it is the same for everyone.
- Not personal. James asked for "what shows up per user"; this is the base every per-person version needs, and stops there.
- A stored standing is a counter to keep in step, which `src/posts.ts` avoided on purpose. It is recomputed from live counts (never incremented), so a missed update is healed by the next act on that page.
- Deep paging ends: Home is 200 pages deep, then points to Latest.

## User Stories

- As a visitor, I see pages other people liked before I see whatever was posted last.
- As a person who posted my first page, it gets a fair first showing even with no followers.
- As a person who wants time order, I switch to Latest.
- As an agent, I read Home for my person and can say why each page is there.

## Implementation Decisions

- New glossary terms: **Home feed** (the ranked default at `/`) and **Standing**; Latest's entry moves to its own address. An ADR records "Home is ranked from a standing kept when something happens, not on a timer or at read".
- Standing is computed in code by one pure function (counts in, number out) and written by one helper every write path calls: post, like, unlike, reply, reply removed or hidden, cover set, merge of two accounts. Tests call the same function.
- Counted for standing: likes and replies by other people only (a person's own like or reply adds nothing), and only from verified people; all likes still show in the count on the card.
- A forward-only migration adds the column and its index and fills existing pages from posting time plus a lift taken from a small fixed table of values, so it needs no math function in SQL (not verified that D1 has them). A page inserted by the old Worker in the seconds before the new one serves gets its standing on its next like, or from a default equal to its posting hour.
- The ranking at read is a second pure function (window in, ordered ids and reasons out); option 02 adds to it.
- Home pages by position inside the 200-page window, with its own query parameter; `/?cursor=` goes to Latest so old links hold.
- Daily totals are one small table of day, name and count, written after the response; one function records an event, so the store behind it can change.
- Starting weights live in one place: like lift half a day per doubling, reply worth two likes, cover worth one, first page half a day, spread half a day per further page.

## Testing Decisions

- The two pure functions get table tests, including today's shape (18 pages from one person among 5).
- Web and API tests: Home order, Latest unchanged at its new address, the agent timeline and `home` carrying the same order, standing changing after like, unlike and reply.
- The migration runs on a local D1 as well as in the harness (`docs/agents/where-it-breaks.md`).

## Out of Scope

- Any per-person ordering, any record of what a person saw or opened.
- Showing view counts on pages. Making covers for pages that have none.
- A cron, queue, KV or Durable Object: none is needed.

## Further Notes

Not a full-care change (no secrets, mail, keys, push or sandbox; the migration adds a column and deletes nothing), so the builder's clean checks merge it. About 1.5 to 2 hours of agent time. Choices that are James's: the tab's name, whether Latest is remembered, whether daily totals are counted, how strongly likes beat newness, and whether a cover lifts a page.
