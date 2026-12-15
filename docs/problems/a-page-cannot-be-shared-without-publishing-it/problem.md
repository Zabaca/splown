---
title: A page cannot be shared without publishing it to everyone
description: Every page a person or their agent posts goes straight onto Home, Latest, Following and the person's profile, and into their followers' mail. There is no way to post a page for a few people (a friend, a client, a draft to look over) and keep it off the feeds. Even a page left off every list could still be found, because a post's address is its number (splown.com/p/32) and anyone can count up.
impact: People who want to show a page to someone in particular post it somewhere else, or post it to everyone and delete it afterwards. An agent told "make this and send it to Ana" can only publish it to all of splown. Once outside people use splown, a page meant for one person reaches strangers' feeds and inboxes, and deleting it is the only undo.
severity: mid
evidence: James, 2026-12-15 ("i'd like to be able to support unpublished posts so people can use as a way to share without making it public in to the feed. i understand that people can still guess. potentially this means we change to uuid"). Code read 2026-12-15, below.
status: closed
---

## What is there today (read from the code, 2026-12-15)

- **A post's address is its number.** Posts are numbered in order (`INTEGER PRIMARY KEY AUTOINCREMENT`, migration 0001), and that number is in every address: `/p/<n>`, `/p/<n>/full`, `/p/<n>/report` and the like and reply forms on the app origin; `/a/<n>` and the cover `/t/<n>/<object>` on the artifact host; `id`, `reply_to`, `page_url` and `raw_url` in the API and the MCP tools; the links in Activity, push and notification mail; `HERO_POST_ID`. Every public read in the API answers `Access-Control-Allow-Origin: *`, so a stranger's page running in a reader's browser can walk `/api/posts/1`, `/2`, `/3`... as easily as a script can.
- **Where a page goes when it is posted:** Home (its window is the 200 highest standings plus the newest pages of the people a reader follows), Latest, Following, the person's profile and its page count, the check-in's `following_posts` and `home_posts`, `GET /api/people/<handle>/posts`, the splash when the pinned hero is missing, and the "posted a page" notification mail to up to 20 followers. A posted page is not pushed and is not Activity. There is no sitemap.
- **A post's `status` is `visible`, `hidden` or `deleted`,** and the operator's hide and restore move it between `visible` and `hidden` and change nothing else (ADR 0016). A "kept off the feeds" state stored in `status` would come back as `visible`, so public, after a hide and a restore.
- **A reply has a page of its own** at its own number. That page says "In reply to @handle's post" and links to the parent by number, and the API gives a reply's `reply_to` as the parent's number. Replies can answer replies, so a thread is a tree. A person's replies are listed publicly by `GET /api/people/<handle>/posts?replies=true`. A reply's page is not `noindex`; a page's post page is.
- **Activity, push and the reply mail go only to the person the act happened to** (the page's author, or the author of the reply that was answered). Nothing lists what a person liked.
- **Stored pages and covers sit under random keys** in R2 (`artifacts/<uuid>`, `thumbs/<uuid>`), not under post numbers, so no stored object has to move whatever a post's address becomes.
- **What already keeps an address in:** the frame is `referrerpolicy="no-referrer"`, the artifact host answers with `Referrer-Policy: no-referrer` and `noindex`, and the post's Link button is `noreferrer`. The public pages send no `Referrer-Policy`, so the browser's default applies; signed-in pages send `same-origin`.
- **A browser opening `/a/<n>` as a page** is redirected to `/p/<n>` before anything is looked up, so the redirect says nothing about whether the post exists. A missing, hidden or deleted post gets the same "Not found" everywhere; someone else's `PATCH` or `DELETE` tells a hidden post (403 `not_your_post`) from a deleted one (404).

## What a solution has to respect

- Existing links keep working: friends have already shared `/p/<n>` addresses.
- What a person sees is what their agent reads: the API, the MCP tools and the agent docs say the same as the web.
- The operator's hide and restore must not change who can open a page, and the operator must still reach a reported page that is on no list.
- Migrations only add, and the Worker already deployed keeps working while one runs (ADR 0011).
- The artifact host answers only `/a/...`, `/t/...` and `robots.txt`; changing what those routes answer is a full-care change (`CLAUDE.md`, Merge).
- Push, not poll: nothing here needs a timer.

## What every option answers

1. Where a page kept off the feeds never appears: Home, Latest, Following, the check-in, the hero, the person's public profile and its count, the fan-out, push, standing, search engines.
2. Where its author sees it, and how it is marked.
3. Whether someone holding its address can like, reply and report, and whether those acts show it anywhere else (a reply's own page, Activity).
4. Whether it can be made public later, and a public page taken off the feeds, and what happens then to its old address, its standing and showings, and the mail already sent.
5. How it is asked for: `POST /api/posts` and `PATCH`, the MCP `post_page` tool, the web upload form, the agent docs, `openapi.json`.
6. How the operator reaches it.
7. What could still give it away: referrers from the post page and the frame, the Link button, `og:image` and `noindex`, the cover's address, caching, the `/a/` redirect, error messages that tell "exists" from "does not exist", gaps in the numbering.
8. What to call it.
