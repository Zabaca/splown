# Home is ranked from a stored standing, and the server records reading

`/` is **Home**, a ranked feed, and **Latest** (newest first, what `/` was) is a tab beside it at `/latest` (James, 2026-12-06: option 03 of `docs/problems/home-shows-everyone-the-same-newest-first-list`, "option 3 now but do not show reason"). Chosen over leaving one newest-first list for everyone, where one person posting often filled the first screen (18 of 23 pages were one person's) and nothing measured whether the first screen worked. No reason for a card's place is shown or returned anywhere.

## Standing: one stored number, recounted, never incremented

Each page has `posts.standing`, in hours: its posting hour, plus 12 hours per doubling of (likes + 2 x replies + 1 for a cover), plus 12 for a person's first page, plus, once Home has shown it 50 times, up to a day for a high open rate or minus half a day for a low one. Only likes and replies by other people who have confirmed an address count. Because the posting hour is in the number, newer pages start higher and nothing decays on a timer.

This reverses the stance `src/posts.ts` stated, "no counters to keep in step", for this one column. The alternative, computing every page's standing at read, would sort the whole table on every Home view. So the number is stored, and kept true the only safe way: every act that changes an input (a page posted, a like or unlike, a reply or a reply removed, a cover change, a merge, a page's showings reaching 50, 100, 200 and so on) recounts the live rows and writes the result (`refreshStanding`). It is never incremented, so a missed call is healed by the next act on that page. A page with no standing (inserted by a Worker older than migration 0011) reads as its posting hour.

## The order at read

Home takes the 200 highest standings in one walk of the index `posts_by_standing` and orders them with the pure `rankHome` (`src/ranking.ts`, where every weight lives in `WEIGHTS`): each further page of one person loses half a day; two pages of one person are never side by side while another person's page is left; every sixth place goes to a page still being introduced (shown fewer than 50 times). A signed-in person's window also holds the newest three pages of each person they follow, and their order adds a day for a followed person's page, half a day for a person whose page they liked, a little for a page their follows liked this week, and takes off a day for a page they liked, a week for one they opened, and a day per showing from the third showing without an open. Only the posts of the screen asked for are then read in full.

A ranked list cannot page by post id, and it cannot page by position either: sending a screen changes the order (showings count, a third showing sinks a page a day, an opened page a week), so position 12 after the first screen is not where the first screen ended. As first built, Home paged by position and "More pages" could repeat cards and skip others. Since 2026-12-06 the "More pages" link (`/?at=`) and the API's `next_cursor` carry a **mark**: the ids of the pages this visit was already sent. A later screen is the order as it is now with those left out, so paging sends no page twice and reaches every page of the window, for a visitor, a signed-in person and an agent alike. Home still ends after 200 pages and then points to Latest.

Chosen over storing the first screen's order (a table, a write and a trim for every visit) and over signing a snapshot of the order into the link (longer, and needs a secret). The mark is `s` plus the ids in rising order, each as its distance from the one before in base-128, as base64url: one or two bytes a page, so the last link of a full Home (188 ids) is about 250 letters while ids sit close together and about 500 if they are thousands apart. It costs no read and no write. It is not signed because it grants nothing: it only names pages to leave out of a list the reader may see anyway. A value that is not a mark starts from the top, and a plain number (an old link) is a position in the order as it is now, whose next link is a mark again.

What a mark does not fix: the order of the pages not yet sent is the order now, not the order when the visit began, so another person's like between two screens still moves a page up or down the screens that are left. It is sent once either way.

## Recording, without a ping

What was shown and opened is written by the server that sent it, after the reply (`waitUntil`), in one batch. No page, script or agent reports back ("Push, not poll", `CLAUDE.md`). It is "sent", not "seen".

| Store | Holds | Written when | Removed when |
|---|---|---|---|
| `post_totals` | per page: showings on Home, opens from Home, by anyone but its author | a Home page is sent; a post page is sent to a reader who came from Home | never |
| `reading` (the reading record) | per signed-in person and page: showings on their Home, when they opened it, when the row was last touched | the same two moments, for a signed-in person | untouched for 90 days, in the batch their next Home view writes; all of a person's rows when they press Clear on `/me`; with a merged account |
| `daily_totals` | per UTC day and name: views of Home, Latest and Following, and opens by where they came from, split visitor and person | each of those pages is sent | never |

A visitor adds to the totals only: no row and no cookie of splown's. (Separately, the public pages are measured by PostHog, by browser and not by person, [ADR 0019](0019-public-pages-are-measured-with-posthog-by-browser-not-by-person.md): its own record, in its own store, keyed by a random id in the browser's `localStorage`; it is not the reading record and holds no account.) An agent's API or MCP read, a crawler, a link preview and a prefetch add to nothing. Where an open came from is read from the `Referer` our own pages send.

## Consequences

- A Home view writes: about 13 rows for a visitor and 25 for a signed-in person, where Latest wrote none (it now writes 1). D1 takes writes one at a time; at some thousands of daily readers this is the part that needs a queue or Analytics Engine, each a new binding (`test/wrangler.test.ts`).
- Read cost grows with the window, not with the table: about 4 rows read per page in the window, so near 800 for a visitor at a full window, roughly double for a signed-in person.
- The weights are guesses made with 23 pages and 6 likes. They are one object; `daily_totals` (opens per Home view against opens per Latest view) and `post_totals` are what to judge a change by.
- There is no account deletion yet. When there is, it removes the person's `reading` rows in its own batch.
- Not kept true by an act: an operator hiding a reply by hand, and a person confirming their address (their earlier likes start to count). Both heal at the next act on the page.

**2026-12-15 (ADR 0018):** the window's walk is of `posts_by_standing_public`, which holds public pages only; an unlisted page is never in Home's window. `posts_by_standing` is kept for the Worker deployed before.
