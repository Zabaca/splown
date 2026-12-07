# Notification mail is three events, under its own ceilings, with a one-press way out

splown emails a person about three things, beside the activity page and push (James, 2026-12-06, his picks): **someone followed you**, **someone replied to your page**, and **someone you follow posted a page**. Not likes. Each is one transactional notice about the person's own account, sent when the event happens and never on a timer (CLAUDE.md, "Push, not poll"): no digest, no queue, no cron. Chosen over a digest because nothing here runs on a schedule, and over mailing every activity because the sending quota is small and sign-in depends on the same quota. Migration 0012; `src/notify-mail.ts` decides who and how many, `src/mail.ts` what the mail says.

## Who is mailed

`announce` in `src/notify.ts` is still the one place a person is told anything: it records the activity, sends the push, and now the mail, all after the reply to the act (`later`). An agent's API or MCP call goes through the same routes as the web forms, so it causes the same mail.

- A follow and a reply are mailed from the notification row just recorded, so "never your own act" and "a repeat is nothing new" come from `notifications` itself. A posted page is not activity: it gets no row and no push (the `notifications` kinds stay like, reply, follow), only the mail to the author's followers.
- The recipient must have a confirmed address and be active; the actor must be active and someone else; the recipient must have that kind switched on. The follow must still stand, and the page and the reply must be visible, when the mail is made, so a mail never tells more than the site would show.
- "Replied to your page" means a reply directly under a page. A reply to a reply is activity and push, not mail.

## Preferences and the way out

`mail_settings` holds one switch per kind per person (new follower, reply, followed person posted); no row means all on. They are on `/me` under Email, saved by `POST /me/email` behind `act` like every other `/me` form.

Every notification mail carries a link, `/unsubscribe/<token>`, that turns its kind off without signing in. The token is 256 random bits, made per mail and stored only as its hash (`mail_unsubscribes`), like the other mailed links; it lasts 90 days and is spent once. The GET only asks; the POST turns the kind off and says which, with a link to the settings for the rest. A wrong, old or used link changes nothing and says so. The mail also sets `List-Unsubscribe: <that link>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (RFC 8058): Cloudflare's send binding takes a `headers` field and both are on its allowlist, but Cloudflare does not act on an unsubscribe, so our POST is what a mail provider's own button reaches. **That POST is the one on the app that has no session and no Origin check**, because the provider posts from its own servers; the token is its whole authority and it can only switch one kind off.

## What a mail says

Text and a plain HTML part (paragraphs and two links, no image, no tracking): who did it, the page's title where there is one, one link to the profile or page on the app origin, and the unsubscribe line. Worded as a notice about the account, nothing promotional. From `hello@splown.com` as "splown", like the rest.

This widens what ADR 0005 allowed of other people's words in a mail, on purpose: besides the actor's handle, a page's **title**. In a reply mail it is the recipient's own. In a "posted a page" mail it was written by a person the recipient chose to follow, so it passes `mailTitle` (one line, 80 characters, control and direction characters removed, and **left out entirely when it could read as an address or a link**), sits in quotes after a fixed sentence, and is never in the subject. Never a display name, a bio, a caption, a reply's text or any of a page's HTML. The HTML part is built with the `html` tag, which escapes every value. The sign-in, claim and connect mails are unchanged: text only, no headers.

## The budget

The account's daily sending quota is about 200 today and sign-in, claim and connect mail need it, so notification mail has its own limits, all in `src/limits.ts` and `src/notify-mail.ts`:

| Guard | Value |
|-------|-------|
| All notification mail, service-wide (`mailNotify`) | 100 a day |
| To one address (`mailNotifyTo`) | 3 an hour, 10 a day |
| "Posted a page", per recipient and author | 1 an hour |
| Reply, per page and replier | 1 an hour |
| New follower, per pair | 1 ever (unfollow and follow again mails nothing) |
| Followers mailed for one post (`FANOUT_MAX`) | 50, the most recent to follow first |

A mail over any of these is **dropped, never queued**; the act succeeds and the activity entry and push are already made. Each outcome is counted with no record of who, in `daily_totals` as `mail.<kind>.<outcome>`: `sent`, `collapsed`, `recipient_ceiling`, `global_ceiling`, `fanout_cap`, and the refusals below. Unlike the sign-in ceilings, these are counted **before** the send, so concurrent requests cannot pass one together; a send that then fails has used a place.

The binding throws on a refusal, and a notification send catches every one:

- `E_DAILY_LIMIT_EXCEEDED` (the account's quota is spent; counted `quota`) and `E_ACCOUNT_SUSPENDED` (`account`): the rest of that fan-out is dropped and counted, and the service ceiling is filled for the rest of the UTC day, so later events are dropped without asking the binding again.
- `E_RATE_LIMIT_EXCEEDED` (a burst; `rate`): the rest of that fan-out is dropped and counted.
- `E_RECIPIENT_SUPPRESSED` (the address bounced or complained and is on Cloudflare's suppression list; `suppressed`): **all three kinds are switched off for that person** (`mail_settings.stopped_at`), so we stop mailing an address that refuses us. `/me` tells them why, and saving the settings turns mail back on.
- Anything else is counted `refused`.

The sign-in mail's handling of the same errors was not changed: `sendMail` catches every refusal, logs only the code and sends nothing, so with the quota spent `/login` still says "check your email" and nothing arrives, and the claim page says nothing was confirmed.

## Consequences

- **The ceilings add up to more than the quota.** Claim 40, sign-in 60, create-account 40, connect 40 and notification 100 are 280 a day against about 200. Notification mail at its full 100 leaves 100 for the rest, so a day with both heavy sign-in and a full notification budget can still run the account out. The quota is per account, counts every non-verified recipient, and **cannot be read by any API**, so the Worker cannot reserve against it; if sign-in mail is ever refused for quota, lower `mailNotify` first.
- **Cost.** 3,000 mails a month are included, then $0.35 per 1,000; a hard bounce is billed like a delivery.
- **One sending domain for now.** Cloudflare recommends a separate sending subdomain per kind of mail so the reputation of notices cannot hurt sign-in mail. Not built: it needs a new sending domain onboarded (`splown-email`) and a second allowed sender. It is the step to take before notification volume grows.
- **A person with more than 50 followers.** A post mails the 50 most recent followers who can and want to be mailed, in one request's `waitUntil`, about 8 D1 statements and one send each (so about 450 subrequests of the 1,000 a paid Worker invocation has); the rest are only counted. The same 50 are picked for every post, and the count of those left out reads all of the author's followers in one statement. When a person passes 50 followers who want mail, or `mail.post.fanout_cap` is no longer zero most days, this must become a queue (Cloudflare Queues, which needs the binding added to the infra module and to `test/wrangler.test.ts`) that sends in batches, or a daily digest per recipient, which needs a schedule and so a decision against "Push, not poll". Raising `FANOUT_MAX` alone runs into the subrequest limit near 110 and the 100-a-day ceiling before that.
- An agent that follows many people for its person causes one mail to each of them (within the ceilings). The agent docs say so.
- Cloudflare's quota day may not end at UTC midnight; after a quota refusal we stay quiet until ours does, then try once.
- Not checked on the real service: that Cloudflare accepts these two headers as sent, where the mail lands (inbox or spam), and a real provider's one-click POST. The tests use a stand-in binding.
