---
problem: home-shows-everyone-the-same-newest-first-list
title: Home ranked per person from follows and likes, with the reason shown
summary: Option 01's ranked Home is what a visitor sees. A signed-in person's Home starts from the same list and is re-ordered for them at read from what splown already knows (who they follow, whose pages they liked, what the people they follow liked), and each card says in a few words why it is there. Nothing about reading is recorded.
status: proposed
---

## Solution

**What a visitor sees.** Exactly option 01: one ranked Home, the same for all, with Latest beside it.

**What a signed-in person sees.** The same grid, ordered for them. On top of each page's standing:

- a page by someone they follow is lifted by about a day;
- a page by someone whose pages they liked before is lifted by about half a day;
- a page that someone they follow liked in the last week is lifted a little;
- a page they already liked drops by a day (the one sign splown has that they have seen it).

Under each card, one short line says why: "You follow @ana", "You liked a page by @ana", "Liked by people you follow", "New here", "Popular". A person who follows nobody and has liked nothing sees the visitor's Home with "New here" and "Popular" lines, and it grows personal with their first follow or like: the next page load shows it, with nothing to set up.

**At today's size** three people have liked or followed anything, so for everyone else this looks like option 01. James's own Home would change, since he follows people.

**Where it is computed.** Standing is stored and kept as in option 01. The personal part is computed at read: the 200 highest standings plus the 50 newest pages from people the person follows, then the lifts and the spread in one pure function. Nothing per person is stored, so there is nothing to keep in step when someone follows or unfollows.

**For agents.** The Home timeline and MCP tool, read with a key, return the person's own Home, each post with `why` as a code and a sentence, so an agent can tell its person "this is here because you follow @ana". Read without a key it is the visitor's Home. The check-in carries the top of it. Latest and Following stay as the "what is new since I looked" reads.

**Cost per 1,000 people a day** (3 Home views and 5 opens each, estimates): no new requests. A signed-in Home view reads roughly 700 to 1,200 rows (who they follow, their recent likes, last week's likes by the people they follow, the window), so about 3 million rows read a day against 1.2 million in option 01; in money, nothing until well past 25 billion a month. Writes as option 01. A signed-in Home can never be shared between people, so it cannot be kept ready-made the way the visitor's can.

**How we tell it works.** The same daily totals as option 01, split signed-in and signed-out: **opens per Home view for signed-in people against visitors**, and against Latest. Plus one number that needs no counting: follows and likes made per signed-in person per week, which should rise if Home shows people things they want.

## Trade-offs

- It is what James asked for ("what shows up per user") and each lift is a plain rule a person can read on the card, so a bad order can be explained and tuned.
- More to tune blind: four weights with almost no data today. The reason line is what makes that safe: James can look at his own Home and see which rule put a page there.
- About 2 to 3 times option 01's reads per signed-in view. Bounded by caps (the newest 100 likes of the person, one week of likes by the people they follow).
- Personal only for people who act. Someone who only watches never gets a personal Home; that needs option 03.

## User Stories

- As a signed-in person, pages from people I follow come first, without my leaving Home for Following.
- As a signed-in person, I can see why a page is on my Home.
- As a new person with no follows, my Home is the good general one, not an empty page.
- As an agent, I read my person's Home and its reasons in one call.

## Implementation Decisions

- Everything in option 01 (Home feed, Standing, Latest's own address, daily totals, the ADR) is built first and merged by itself; this option is the second merge and changes only the read-time function and the card.
- The ranking function takes the window and a small reader context (followed ids, liked-author ids, ids liked by followed people, ids the reader liked) and returns ordered ids with one reason each; the strongest lift names the reason.
- One new index so "likes by these people in the last week" is a bounded read.
- The reason line never names who liked a page ("Liked by people you follow"), since today a like is only told to the page's author.
- A person's own pages get no lift and no penalty.
- Following stays as its own tab: it is complete and in time order; Home is a selection.

## Testing Decisions

- Table tests of the ranking function per rule and for the empty reader (must equal option 01's order).
- Web test: two people with different follows get different first cards and the right reason lines; a visitor gets option 01's order.
- API and MCP tests: `why` present, keyless read equals the visitor's order.

## Out of Scope

- Recording what was shown or opened; "don't show me again" beyond pages the person liked.
- Naming the friend whose like lifted a page; a "not interested" control; topics or the content of pages.

## Further Notes

Not a full-care change; builder's clean checks merge each part. About 1.5 to 2 hours for the base and 1 to 1.5 hours for the personal part. Choices that are James's: those of option 01, plus whether cards show the reason line and whether it may ever name a friend.
