---
problem: a-page-cannot-be-shared-without-publishing-it
title: Every page gets a random address, and numbers only lead to public pages
summary: Every post, old and new, gets a random address, and that is the address splown prints everywhere (cards, page_url, raw_url, covers, API ids, mail). An old number still opens a public post, by redirect on the web and directly in the API, and never an unlisted one. Unlisted is then only about lists, and a page keeps one address whatever its visibility.
status: proposed
---

## Solution

**What a person sees.** Every post page is at `/p/` followed by 22 random characters, the pages already up included. An old link such as `/p/32` redirects to the page's address while the page is public, so nothing already shared breaks. Unlisted is as option 01 describes it, with one difference: **a page's address never changes.** Unlisting a public page takes it off every list, but everyone who has its address, including anyone who saw it on Latest or in a follower's mail, can still open it. Making an unlisted page public changes nothing about its address.

**For agents.** A post's `id` is its address for every post (a string). A number is still accepted on every route for a public post, so ids an agent stored before keep working. Latest's `next_cursor` stays as it is, so "what is new since I last looked" is unchanged.

**The problem's questions** are answered as in option 01, except:

- *4, changing it later:* no change of visibility changes the address, so no link breaks and unlisting is not a take-back. A person who regrets posting a page publicly deletes it.
- *7, what could give it away:* a public page's number is no longer printed anywhere, so the count of posts is not in any address (it can still be read from a Latest cursor or by trying numbers).
- *8, the word:* the same, **Unlisted**; what option 01 calls the unlisted address is every post's **address** here.

## Trade-offs

- One address per page for its whole life, so unlisting never strands anyone.
- Unlisting is not a take-back: everyone who saw a page while it was public keeps it.
- Every address changes form: every card's frame, every `page_url` an agent kept (old ones still work), every test that names `/p/<n>`. The API's `id` changes type for every post, which breaks an agent or client that treats it as a number, although numbers are still accepted as input.
- Little more safety than option 01 for public pages: they are public anyway, and their numbers still answer.
- The migration writes a new column on every post row (no existing value changes).

## User Stories

- As a person, I post a page unlisted and send its address to a friend; later I make it public and the address I sent still works.
- As a person who unlisted a page, the people I already sent it to keep it.
- As an agent, the ids I stored before keep working, and new ones are strings.
- As a stranger, I cannot tell from a page's address how many pages splown has.

## Implementation Decisions

- Option 01's columns, resolver, link function, list conditions, reply inheritance, fan-out condition, headers and records, with the link function always writing the address. The new ADR says every page has a random address and numbers only lead to public pages.
- **Filling existing rows.** Either the migration fills every post's address in SQL with `randomblob` (not verified as a strong random source on D1), or, safer, the new Worker gives a row its address the first time it writes a link to it (one guarded update) and a later migration fills whatever is left. A page the old Worker posts during the deploy has no address until then and is served by its number, which works because it is public.
- **Old numbers.** `/p/<n>` of a public page answers 301 to its address (safe to cache: the address always answers). `/a/<n>` and `/t/<n>/<object>` keep serving public pages directly, since browsers and chat previews hold old cover addresses for up to a year.
- `HERO_POST_ID` stays a number: it is set by hand and never printed.

## Testing Decisions

- Option 01's tests, with "its number is in no address" now asserted for public pages too.
- Every old form of a public page's address redirects or serves; an unlisted page's number answers as a deleted one does.
- The API accepts numbers and returns addresses; the MCP schema takes both.
- A visibility change in either direction leaves the address the same.

## Out of Scope

- Retiring numbers altogether, which this makes possible later.
- Everything option 01 leaves out.

## Further Notes

Full-care for option 01's reasons, and it changes the address of every frame and cover on the artifact host; `splown-reviewer` reads the same parts plus the redirects. About 4 to 5 hours of agent time plus the review, and far more test changes than option 01 (an estimate). Choices that are James's: option 01's, minus the take-back, plus whether old numbers redirect for good (recommended yes).
