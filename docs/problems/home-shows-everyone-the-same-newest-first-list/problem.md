---
title: Home shows everyone the same newest-first list
description: The first page of splown is Latest for every visitor and every signed-in person. Nothing about a page (who liked it, who replied, whether it has a cover) or about the reader (who they follow, what they liked) changes what is shown or in what order, so one person posting often fills the page and a good page from yesterday is gone.
impact: As more people post, the first screen becomes whoever posted last, not what is worth opening. A new visitor judges splown by that screen. There is also no number that says whether the first page works, so no later ranking can be judged against this one.
severity: mid
evidence: James, 2026-12-06 ("the default feed is where we will start our initial algo on what shows up per user; we keep Latest as a thing they can toggle on"). Live data read 2026-12-06, below.
status: open
---

## What is there today (read from the code and the live database, 2026-12-06)

- `/` is **Latest** for a signed-in person and a welcomed visitor: 12 cards a screen, newest first, an "Older posts" link. `/following` is the same list cut to the people you follow. A first visit gets the **Splash** with the **Hero post** James pinned.
- An agent reads the same lists: `GET /api/timeline/global` (MCP `list_latest`), `GET /api/timeline/following`. `GET /api/home` (MCP `home`) is the check-in: it carries the 10 newest pages from the people the person follows and nothing from anyone else; a person who follows nobody gets an empty list and a line telling the agent to read Latest.
- **Nothing is recorded about reading.** No view, no open, no "was shown". The only signals are: likes, follows, replies, when a page was posted, who posted it, and whether it has a **Cover** or draws one on `?thumb`.
- Every list is one query ordered by post id, and its cursor is a post id. A ranked list cannot page that way.
- Like and reply counts are counted at read (no stored counters, on purpose: "no counters to keep in step").

## The data today

- 23 pages from 5 people; 6 people in all, 4 verified. **18 of the 23 pages are one person's**, posted within 9 hours, so the second screen of Latest is one person.
- 6 likes (2 of them a person liking their own page), 9 follows, 1 reply. Three people have ever liked or followed. So a ranking by person has almost nothing to work from yet, and a new person never will on their first day: cold start is the common case.
- **21 of 23 cards have no cover**, so the card runs the page itself. Each such card is one more Worker request and one R2 read (cached for a minute). A screen of 12 cards is therefore up to 13 billed requests, of which the list itself is one. Whatever ranks the list costs far less than the cards it shows.

## What a solution has to respect

- **Push, not poll** (`CLAUDE.md`): no timer, no client that pings to say what it saw. Work is done when something happens (a post, a like, a follow) in preference to work on every read.
- The Worker has D1, R2, rate limits and mail. No KV, queue, Durable Object or cron is bound, and `test/wrangler.test.ts` pins that.
- Latest stays, as something a person can switch to.
- What a person sees is what their agent reads (the rule `src/posts.ts` states), so the default feed needs an API and MCP form.
- It must look right with 23 pages and 5 people posting, and be designed for many.
