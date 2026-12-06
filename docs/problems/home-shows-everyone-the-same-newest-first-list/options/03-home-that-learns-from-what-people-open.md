---
problem: home-shows-everyone-the-same-newest-first-list
title: Home that learns from what people open
summary: Option 02, plus splown starts recording reading. Each page gets totals of how often it was shown and opened, and each signed-in person gets a private record of what they were shown and opened. Open rate enters the standing, pages a person has opened or passed over several times sink for them, and every new page is guaranteed a set number of showings.
status: accepted
---

## Solution

**What a visitor sees.** The ranked Home of option 01, where standing now also reflects how often a page is opened when shown, so a page people open but do not like still rises. One card in six is a page "being introduced": every new page keeps that slot until it has been shown 50 times, and only then can a low open rate count against it. Visitors are counted in totals only; splown keeps nothing per visitor and sets no cookie for it.

**What a signed-in person sees.** Their per-person Home of option 02, and it moves: a page they opened drops out of the first screen, a page shown to them three times without an open sinks, so a return visit shows something new even when nobody posted. Reason lines gain "Often opened". Their settings page says what is kept and has a button to clear it.

**What is recorded, and how, without a ping.** The server already knows which 12 cards it sent and which page was opened, so both are written in the same request, after the response. That is "sent", not "seen": on a phone a person may see 2 of the 12. A closer count without any extra request is possible (the page notes how far the person scrolled and the next request carries it) and is left for later.

**For agents.** As option 02. An agent's reads are never counted as showings or opens, or agents checking in would drown the signal. The post gains `opens` only if James wants counts public.

**Cost per 1,000 people a day** (3 Home views and 5 opens each, estimates): no new requests. Reads as option 02 plus the person's record, about 4 million rows a day. **Writes are the change:** about 13 rows per Home view and 2 per open, so about 49,000 rows written a day, 1.5 million a month. D1 includes 50 million written rows a month (about 33,000 daily people at this rate) and then charges $1 a million, about $1.50 a month per further 1,000 daily people. Every read becomes a write, and D1 takes writes one at a time, so this is the option that would first need a queue or Analytics Engine (neither is bound today; each is a binding in `wrangler.jsonc`, a change to the pinned test, and for a queue a consumer, with the infra module unchanged as far as read, not tried).

**How we tell it works.** The richest numbers: open rate per page and per reason line, opens per Home view over time, and the share of a person's Home that is new to them on a return visit.

## Trade-offs

- The only option that can personalise for someone who only watches, and the only one that measures itself fully.
- A new kind of personal data: what each person opened. It needs a line in what splown tells people, deletion with the account, and a limit on how long it is kept (proposed 90 days, trimmed when that person next loads Home, so no timer).
- Open rate over 23 pages and 6 people is noise. Until there are a few hundred opens a day the learning does nothing the rules of option 02 do not.
- Most moving parts, and a write on every read, the opposite of the lean the standing rule asks for.

## User Stories

- As a returning person, Home shows me pages I have not opened yet.
- As someone who posts a first page with no followers, it is shown at least 50 times before it is judged.
- As a person, I can see and clear what splown keeps about my reading.

## Implementation Decisions

- Built as the third merge after options 01 and 02; it adds two stores (per-page totals, per-person record) and one more input to each pure function.
- Standing takes open rate only past 50 showings, and is recomputed at each doubling of showings, not at every open.
- The per-person record is one row per person and page, removed with the account in the same batch that removes the person.
- A reviewer reads this one before merge: it adds personal data and a deletion path.

## Testing Decisions

- Table tests for the introduction slot and the open-rate input; a web test that an opened page leaves the first screen for that person only; a test that an agent's read writes nothing; a test that deleting the account removes the record.

## Out of Scope

- Any client report of what was on screen. Selling, exporting or showing one person's reading to another. Time spent on a page (the sandbox keeps splown from seeing inside it).

## Further Notes

About 2 to 3 hours of agent time on top of option 02, plus a review round. Choices that are James's: all of option 02's, plus whether splown may keep a private per-person record of what was opened, for how long, and whether open counts are shown publicly.

## Accepted, with one change (James, 2026-12-06)

His words: "option 3 now but do not show reason. unnecessary". So this option is built now, including everything it takes from options 01 and 02, with no reason shown anywhere: no reason line under a card, and no `why` field in the API or MCP answers. Wherever this file or option 02 says a card says why, that part is dropped; a reason may still be computed inside the ranking and counted in the totals, never shown.

He answered nothing else, so the planner's recommended defaults stand until he says otherwise: the default feed is called Home; Latest is a tab; one like is worth about half a day at the top and a cover gets a small lift; daily totals are counted; the per-person record of what was opened is kept 90 days.

The standing rule "Push, not poll" binds this build: what was shown and what was opened is recorded by the server as it answers the page or the API read, never by the page reporting back.
