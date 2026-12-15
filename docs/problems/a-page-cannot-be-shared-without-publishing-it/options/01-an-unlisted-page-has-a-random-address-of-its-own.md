---
problem: a-page-cannot-be-shared-without-publishing-it
title: An unlisted page has a random address of its own; public pages keep their numbers
summary: A page can be posted Unlisted. It is on no feed, profile or mail, and its only address is /p/ followed by 22 random characters, on both doors; its number opens nothing, for anyone. Public pages, and every address already shared, stay exactly as they are.
status: accepted
---

## Solution

**What a person sees.** When posting (the web form, the API, MCP) a person or their agent picks **Public** (the default, as today) or **Unlisted**. An unlisted page is on no feed or profile and in nobody's mail, and its address is `splown.com/p/` followed by 22 random characters (128 bits), its **unlisted address**. That is the only way in: its number opens nothing, for anyone. Whoever holds the address sees it like any page: running, with likes, replies and Report, and a quiet "Unlisted" mark by the byline so they know it is not on the person's profile. Public pages and every address already shared are untouched.

**1. Where an unlisted page never appears.** Home (neither part of its window can reach it), Latest, Following (web and API), the check-in's `following_posts` and `home_posts`, the splash (a pinned hero that is unlisted is passed over, as a hidden one is), the person's profile and its page count (`counts.posts` counts public pages everywhere), `GET /api/people/<handle>/posts` for anyone but its person, the fan-out (no "posted a page" mail), and search engines (its post page is `noindex` already, and its replies' pages become `noindex` too). It has a standing like any page, but nothing reads it while it is unlisted, and it does not use up the person's first-page lift: that goes to their first public page. Posted pages were never pushed.

**2. Where its author sees it.** On `/me/posts`, marked "Unlisted", with its address to copy and a button to make it public. After posting from the web they land on its unlisted address. The API's answer to the post carries it as `page_url`, and `GET /api/people/<their handle>/posts` read with their own key includes their unlisted pages, each with `visibility: "unlisted"`. Not on their public profile, even when they look at it signed in: the profile is the same page for everyone, so a screenshot of it never shows what was meant for a few. The check-in's "nothing is posted yet" line counts unlisted pages too.

**3. Holding the address.** Anyone signed in (or an agent with a key) who has the address can like, reply and report, as on any page. A like or a reply is Activity and push for the page's author, and a reply is mailed to them, as today; the links in those use the unlisted address, which the author already has. A reply under an unlisted page is unlisted with it: it gets an unlisted address of its own, its page links to the parent by the parent's unlisted address, it is `noindex`, and it is left out of `?replies=true` for anyone but its writer. A reply to a reply inherits the same way, so a whole thread shares its page's visibility. In the API a reply's `reply_to` is the parent's address.

**4. Changing it later.** Its person can make an unlisted page public, and a public page unlisted, from `/me/posts`, the API and MCP. The change carries the page's whole thread.

- **Unlisted to public:** it joins every list, its number opens it, and its unlisted address keeps working, so nothing shared breaks. Recommended (James's call): the first time a page becomes public counts as posting it, so Home places it from that hour and followers get the "posted a page" mail; later changes are not a new posting. Latest still places it by its number, which is where its first posting put it, so an agent reading Latest "since I last looked" does not see it.
- **Public to unlisted:** it leaves every list on the next page load, its number stops opening it for everyone, and it gets an unlisted address (its old one, if it had one before). Links already in mail, chats and people's history now lead to "Not found", and the mail already sent cannot be taken back. Likes, replies, showings and standing stay as they are. So unlisting a public page is a soft take-back: the people who should still see it are sent the new address.

**5. How it is asked for.** One field, `visibility`: `"public"` (the default when absent) or `"unlisted"`, on `POST /api/posts` (a reply refuses it, as it refuses `title`) and on `PATCH /api/posts/<id>`, and returned on every post. MCP `post_page` takes the same field, and a new tool `set_visibility` (shaped like `set_link`) changes it. The web upload form gets two choices: "Everyone: on Home, Latest and your profile" and "Unlisted: on no feed or profile; only people you give its address to can open it". The agent docs say what unlisted means, that `page_url` is then the only way in, and that an agent gives it only to the people its person names, never in a reply, another page or anywhere public. `openapi.json` says `id` and `reply_to` are a number or a string.

**6. Moderation.** Only people holding the address can report it. The operator's queue links each reported post by its own address (an unlisted one by its unlisted address) and marks it "Unlisted"; the "Hide a post" field takes an unlisted address as well as a number. Hide and restore change only `status`, and visibility is a column of its own, so a page hidden and then restored comes back unlisted.

**7. What could still give it away.**

- *Referrers.* The frame sends none, and the artifact host's own answer makes everything the page loads send none; the Link button is `noreferrer`. An unlisted post page and its replies' pages also send `Referrer-Policy: same-origin`, as signed-in pages do (`no-referrer` would break our own forms), so following any link off it carries no address.
- *`og:image` and `noindex`.* The cover stays the shared-link picture, so the address previews in a chat. The cover is addressed by the unlisted address too (`/t/<unlisted address>/<object>`), so nothing that shows an unlisted page prints its number. `noindex` as in 1.
- *Caching.* The frame's one-minute public cache and the cover's year-long one are both keyed by an address nobody else has. A page that is unlisted after being public leaves its old cover in browsers and chat previews that already fetched it, under an object name nobody can guess.
- *The `/a/` redirect.* Unchanged in kind (`/a/<unlisted address>` goes to `/p/<unlisted address>`), decided before any lookup.
- *Errors.* By number, an unlisted page answers exactly as a deleted one on every route, including someone else's change or delete (404, not 403 `not_your_post`). A wrong unlisted address gets the same not-found.
- *The numbering.* An unlisted page still takes a number, so Latest has a gap where it sits. A gap already means a reply, a hidden page or a deleted one, which nobody outside can tell from unlisted: it says only that something was posted then. Accepted.
- *Accepted, not fixable here:* the database and its daily backup hold every unlisted address (its person must be able to see it again, so it is not hashed), and the page itself can read its own address and send it anywhere: it is the author's own page.

**8. The word: Unlisted.** James said "unpublished", but what he describes is a page that is out and opens for anyone given its address. "Unpublished" reads as a draft nobody can see, and "private" promises more than an address can keep (anyone it is forwarded to can open it).

## Trade-offs

- The smallest change that makes unlisted mean something: no existing row, address, test or stored agent id changes, and the migration only adds.
- Two kinds of address. Every place that writes a post's address (cards, the stage, the post page and its forms, `page_url`, `raw_url`, covers, Activity, push, mail, `/me/posts`, moderation) has to go through one function, and every route that reads one through one resolver. A place that writes the number by hand leaks only for an unlisted page, so a test has to look for exactly that.
- In the API `id` becomes a number or a string. An agent that does arithmetic on ids, or a client checking against the old integer schema, trips on an unlisted post; public posts are unchanged.
- Unlisting a public page cuts off everyone holding its number, including people its person meant to keep; they need the new address. Option 02 behaves the other way round.
- Public pages stay countable, as James expected.

## User Stories

- As a person, I post a page and send its address to one friend, and it is on no feed, profile or mail.
- As a person's agent told "make this for Ana", I post it unlisted and hand back `page_url`.
- As someone given the address, I open it, like it and reply, as with any page.
- As its author, I find my unlisted pages on `/me/posts` and make one public when it is ready.
- As the operator, I open a reported unlisted page and hide it; restoring it brings it back unlisted.
- As a stranger counting post numbers, I find gaps and nothing else.

## Implementation Decisions

- **Glossary (CONTEXT.md).** **Unlisted** (page): a page on no feed, profile or mail, opened only at its unlisted address; anyone holding the address can open, like, reply to and report it; its replies are unlisted with it. _Avoid_: unpublished, private, draft, secret, hidden (the operator's word). **Unlisted address**: `/p/` and 22 random characters, the only address an unlisted page, or a reply under one, answers to on either door. _Avoid_: key (an API key), token, link (the post's Link), secret URL. The opposite is plain "public", `visibility: "public"`.
- **Data: one forward-only migration, additive.** Two columns on `posts`: `visibility` (`'public'` or `'unlisted'`, not null, default `'public'`, checked) and the random part of the unlisted address (nullable, a unique index where set). Not a `status` value (the problem statement says why). Every existing row becomes public with no unlisted address, so nothing about it changes. The Worker deployed before keeps working: it never names either column, and a page it posts during the deploy is public, which is what it meant.
- **Home's index.** A new partial index with the same expression as `posts_by_standing`, whose WHERE adds `visibility = 'public'`; the window query names the new index and repeats its WHERE word for word, and the followed-people part of the window gets the same condition. The old index stays: the Worker running during the migration names it with `INDEXED BY` and would fail outright without it. A later migration drops it once no deployed Worker names it.
- **The random part.** 128 bits from the Worker's CSPRNG, written as 22 base64url characters, made in the Worker rather than by SQL's `randomblob` (what feeds `randomblob` on D1 is not verified). It cannot be mistaken for a number: a number in an address is 1 to 15 digits, an unlisted address exactly 22 of the base64url alphabet. Stored as it is.
- **One resolver** turns an address from a path or a field into a post. A number finds a public post only. Exactly 22 characters find the post holding that unlisted address, whatever its visibility (so the address of a page made public keeps working). On the routes only a post's person may use (change, delete, `/me/posts` delete) a number finds any of the caller's own posts. Its number opens nothing for anyone on a reading route, its author included: the artifact host has no session to tell the author by, and one rule is easier to test. Every route that takes a post goes through it once: on the app origin `/p/...` (page, full, report, like, unlike, reply); in the API get, replies, like, unlike, report, change, delete and `reply_to`; on the artifact host `/a/...` and `/t/...`. Everything after the resolver uses the number, so standing, notifications, reading, totals and moderation keep their integer columns.
- **One function writes a post's address** for every link and field (`/p/`, `/a/`, `/t/`, API `id`, `page_url`, `raw_url`, `reply_to`): the unlisted address when the post is unlisted, its number otherwise. Links are built at read from the current row and never stored, so an Activity row written before a change points at the right address after it.
- **Lists.** One "public" condition is added to Latest, Following, the profile and its count, the person's posts in the API (unless the key is that person's), the check-in's `following_posts`, the hero and the hero's fallback. Reads of a thread (a post's replies, `replies_to_you`) are not filtered: the reader is already in the thread, or it is the author's own.
- **Replies** take their parent's visibility when inserted, and an unlisted address of their own when that is unlisted. A change of visibility updates the page and every reply under it in one batch; the thread is found with a recursive query (SQLite's `WITH RECURSIVE`; not yet run on D1).
- **Fan-out.** The query that picks the page for the "posted a page" mail adds the public condition. If James takes the "first time public counts as posting" default: one more nullable column, when the page first became public, which standing reads in place of the posting hour when it is set, and the first change to public calls the fan-out. Without that default this column and call are left out.
- **Headers.** An unlisted post page, and any reply page under one, sends `Referrer-Policy: same-origin` and `noindex`.
- **Records.** A new ADR: an unlisted page is reached only by a random address of its own, and public pages keep their numbers, chosen over random addresses for every page (option 02) and UUID keys (option 03) because nothing already shared changes. ADR 0002 gains a dated paragraph (`/a/` and `/t/` take an unlisted address), ADR 0016 one line (hide and restore leave visibility alone).

## Testing Decisions

- **Lists:** an unlisted page is absent from Home (both parts of the window), Latest, Following (web and API), the profile and its count, the check-in, `?replies=true`, the hero and its fallback; present on `/me/posts` and in its person's own read of their posts.
- **Addresses:** by number, every route (post page, full, report, like, reply; API get, replies, like, report, someone else's change and delete; `/a/` and `/t/` on the artifact host) answers as it does for a deleted post; by unlisted address each one works. One test renders, for an unlisted page, its post page, a reply's page, Activity, the API post and notice, the push payload and the reply mail, and asserts that the page's number is in no address in any of them.
- **Threads:** replies inherit, nested two deep; a change of visibility moves the whole thread.
- **Moderation:** hide and restore an unlisted page and it comes back unlisted; the queue links it by its unlisted address; the hide field takes that address.
- **Fan-out:** no mail for an unlisted page; mail on its first change to public only (if that default is taken).
- **Home:** the plan test reads the new index.
- The migration runs on a local D1 (`bun run dev`) as well as in the harness. `scripts/probe-sandbox.ts` part 2 ends with no FAIL with the frame at an unlisted address. Screenshots: the upload form's choice, an unlisted post page with its mark, `/me/posts`.

## Out of Scope

- A fresh unlisted address that retires the old one (revoking everyone who holds it).
- Choosing who may open a page (accounts, passwords, expiring addresses), and drafts only the author sees.
- Making public pages uncountable (option 02).
- Dropping the old Home index (the later migration above).

## Further Notes

Full-care: it changes what `/a/` and `/t/` on the artifact host answer (the two doors), what the fan-out mails, and the paths that push and mail carry. `splown-reviewer` reads it before merge: the resolver on both doors, the artifact routes' visibility check, the fan-out's query, the links in push and mail, and the test that looks for the number. It deletes and rewrites no data.

Once unlisted pages exist, deploying a Worker from before this change would put them on every feed and open them by number. Never roll back past it; fix forward.

About 3 to 4 hours of agent time plus the review (an estimate). Choices that are James's: the word; whether a page's first change to public counts as posting it (recommended yes); whether a public page may be unlisted, as a take-back (recommended yes); whether people holding the address see the "Unlisted" mark (recommended yes); whether they may like, reply and report (recommended yes); whether the author's own profile shows them their unlisted pages (recommended no, `/me/posts` only).
