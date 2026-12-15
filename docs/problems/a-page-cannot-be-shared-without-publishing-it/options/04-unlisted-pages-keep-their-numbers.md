---
problem: a-page-cannot-be-shared-without-publishing-it
title: Unlisted pages keep their numbers
summary: The cheapest version. A page can be posted Unlisted, which keeps it off every list and out of the fan-out, and nothing else changes; it opens at its number like any page. Anyone counting up the numbers finds it.
status: proposed
---

## Solution

Option 01's answers to 1 to 6 and 8 (the lists, the author's view on `/me/posts`, replies inheriting, changing it later, the `visibility` field, the form, the docs, moderation and the word), without the unlisted address. An unlisted page is at `/p/<n>` like any other, and nothing on the artifact host changes.

*7, what could give it away:* its number. A script, or a stranger's page running in a reader's browser (the API's public reads allow any page to read them), can walk the numbers and list every unlisted page in seconds. "Unlisted" here means "not on the feeds", not "only for the people I sent it to".

## Trade-offs

- About half of option 01's work, and no change to the two doors.
- No privacy at all against anyone who tries.
- Moving to option 01 later either breaks the number links of pages made unlisted under this option, or leaves those pages countable for good.

## User Stories

- As a person, I keep a draft or a one-off page off Home, Latest and my profile.

## Implementation Decisions

- Option 01's `visibility` column, list conditions, reply inheritance, fan-out condition and moderation note; no second column, no resolver, no change to how an address is written.
- The post page of an unlisted page says "Unlisted: not on any feed; anyone with this address, or who tries numbers, can open it", so nobody mistakes it for private.

## Testing Decisions

- Option 01's list, thread, moderation and fan-out tests.

## Out of Scope

- An address that cannot be counted to (option 01).

## Further Notes

Not a change to the doors. The fan-out's added condition is a change to which mail is sent, so `splown-reviewer` reads that one query. About 1.5 to 2 hours of agent time (an estimate). It fits only if James wants unlisted for tidiness (drafts and one-offs off the feeds) and not as a way to share with a few people, which is what he asked for.
