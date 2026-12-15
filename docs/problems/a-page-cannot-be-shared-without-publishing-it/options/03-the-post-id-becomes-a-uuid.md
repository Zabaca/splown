---
problem: a-page-cannot-be-shared-without-publishing-it
title: The post's id itself becomes a UUID
summary: James's suggestion taken literally. Every post's primary key becomes a UUID, and every table that names a post is rebuilt to name it by UUID. The address is the UUID. Old numbers must still be kept, so old links work, and Unlisted still has to be built on top, as option 01 describes it.
status: proposed
---

## Solution

**What a person sees** is option 02's: every page at a long random address, old number links redirecting, Unlisted as option 01 describes it. The difference is underneath: the number stops being the post's id in the database, and that rewrite is what this option costs.

**What the rewrite is.** One migration rebuilds `posts` and every table that names a post: `artifacts`, `likes`, `reports`, `notifications` (the post and the reply), `post_totals`, `reading` and `moderation_log`, plus `mail_sent`, whose post column is a number with 0 meaning "none" and no foreign key, so nothing checks it. Their indexes are rebuilt with them, among them the one Home's query names, and the two unique indexes that keep a like, a follow or a reply from notifying twice (one of them also uses 0 for "no post"). It has the shape of migration 0005: foreign keys deferred, names kept until the new tables are full, rehearsed on a copy of production, with a D1 export or a Time Travel bookmark in hand (ADR 0011).

**What it breaks, stated plainly.**

- **The Worker already deployed.** In the seconds between the migration and the new Worker, the old Worker looks posts up by number in a table keyed by text: every post page is "Not found" and posting fails, or, if the new key is not declared NOT NULL, a page is stored with no id at all. ADR 0011's rule that the deployed Worker survives a migration cannot hold without a maintenance window or a two-step deploy, and the two-step deploy is option 02 followed by this rewrite.
- **Order.** Today the id is also the order. Latest and its cursor would have to order by posting time, with the UUID to break ties, and every cursor an agent kept (a number) stops meaning anything unless it is translated. Home's paging mark is written as small gaps between numbers and has to be redesigned. Standing's first-page lift compares ids. A time-ordered UUID (version 7) keeps the order but puts the posting millisecond in the address; version 4 does not.
- **Old links.** `/p/32` must keep opening friends' pages, so the old number is kept anyway (a column or a lookup table, kept for good). The number does not go away; it only stops being the key.
- **Agents.** `id` and `reply_to` become strings for every post, and stored ids work only through that lookup.
- **Backups.** Daily backups before and after the rewrite have different shapes. How `scripts/restore-backup.ts` treats a dump taken before the rewrite has not been read.

**Unlisted itself** still has to be built as option 01 lists it: the visibility column, the list conditions, the thread, the fan-out, the headers, moderation, the API field, the form and the docs.

## Trade-offs

- The only option that takes the number out of the database's keys.
- Costs by far the most: a rewrite of every post-related row of friends' data, a broken deployed Worker during the deploy (or a window), every agent's ids and cursors, Home's paging mark.
- Gains nothing for unlisted pages over options 01 and 02: a UUID's 122 random bits protect an address exactly as well as 128, and the old number has to be kept anyway.

## User Stories

As option 02's.

## Implementation Decisions

- Two deploys, so the running Worker survives: option 02 first (random addresses beside the numbers), then a rewrite that makes the address the key and keeps the number as a plain column. Done in one step it needs an announced window with the site down.
- Version 4 UUIDs for addresses, and the order kept by posting time; or version 7, if James accepts the posting time being readable from the address.
- An ADR that reverses the numbered id (migration 0001), saying why, and an amendment to ADR 0011 for the window or the two steps.

## Testing Decisions

- The rewrite migration on a copy of production: same row counts per table, every foreign key resolving, every old number reaching its post.
- Option 02's tests, plus Latest's order and cursor by time, and Home's new paging mark.
- The restore script run on a backup from before the rewrite.

## Out of Scope

Everything that option 01 leaves out.

## Further Notes

Full-care twice over: it rewrites every post-related row and changes both doors. It needs `splown-reviewer`, a rehearsal on a production copy, and an export in hand before it is applied. It contradicts ADR 0011's rule that the deployed Worker survives a migration unless it is done in two deploys. A day or more of agent time plus the rehearsal (an estimate).
