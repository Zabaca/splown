# Where splown breaks

Failure modes that come from how splown is built: what a change can break even when the tests pass. `splown-reviewer` checks every diff against this list; `splown-planner` names the items a plan touches. The decisions behind them are in `docs/adr/`.

**The two doors** (`src/app.ts`, `src/origins.ts`; ADR 0002)
- One Worker answers two hosts. A new route belongs to exactly one door: the artifact host answers only `/a/:id`, `/t/...` and `robots.txt`, the app host everything else and 404s `/a/*` and `/t/*`. A route mounted without the host gate is reachable on the artifact host, beside strangers' HTML.
- `/a/:id`'s policy is exactly `sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox`, and the `sandbox` attribute of a frame where a page runs in full matches it (both read `ARTIFACT_SANDBOX`); a card's frame is `allow-scripts` alone. Adding `allow-same-origin`, `allow-forms`, `allow-modals`, `allow-downloads` or any `allow-top-navigation` hands strangers' pages an origin or a way out; `test/artifact.test.ts` pins it, and `scripts/probe-sandbox.ts` is the real-browser check for any change near it (its part 2 must end with no FAIL).
- A page may open a new tab, so the public pages send `Cross-Origin-Opener-Policy: same-origin` (`PAGE_COOP`, set in `page()` in `src/web.ts`). A page that holds a stage and answers without it gives the new tab `window.opener`, and with it a way to navigate splown's tab in browsers that allow that. Chromium refuses that navigation by itself, so only the probe's "has opener" reading shows the header is gone.
- A post's link is drawn only by `stage()`, from `linkHost()`, which checks the stored value again with `parseLink`. Its label is the host and nothing a stranger wrote; a title or caption in the label would let the words name one site and the address another. The address reaches the page only through the `html` tag's escaping.
- A frame of an artifact is written by `stage()` (full) or `thumbnail()` (card) in `src/web.ts`, never by hand elsewhere, or it loses the notice and report link or the sandbox.

**What search engines may find** (`INDEXABLE` in `src/posts.ts`, `src/sitemap.ts`; ADR 0017)
- Whether a post is indexable is written once, as `INDEXABLE`, and read from the post row's `indexable` column and by the sitemap's `WHERE`. A second copy of the rule (a page that decides for itself, a sitemap query with its own conditions) lets a page be listed that its own page marks `noindex`, or the reverse. Unlisted pages (ADR 0018) are kept out by `LISTED` inside it; a list that reads posts without `LISTED` shows them.
- A page that may be indexed gets its address through `canonical` in `layout()` and never carries `noindex`; a page with `noindex` carries no canonical link. A canonical address is `APP_ORIGIN` and a path, never the request's query or host.
- A post page's title is `pageTitle` in `src/web.ts`: the author's, then " by @handle on splown". Dropping the suffix lets "Sign in to Google" be a tab and a search result under our name. The full-screen view keeps the plain label.
- The artifact host stays `Disallow: /` (but covers) and `X-Robots-Tag: noindex`; the sitemap is the app origin's and must never list an `/a/` address.

**Unlisted pages and the addresses of posts** (`src/address.ts`; ADR 0018)
- A post's address in any path, link, notice, push or mail is written by `postAddress` (the key when unlisted, else the number) and read by `parseRef`, `refClause` or `postOf`; `test/unlisted.test.ts` fails the build on a hand-written `/p/${x.id}`, `/a/` or `/t/`. A hand-written number leaks the secret in a mail, a push or an Activity link, and the tests of public pages never show it.
- A number finds only a public post, and must answer exactly as a number that never existed (same status, body, headers, same point in the flow, same rate-limit cost). A new route that looks a post up by number and answers differently for an unlisted one tells a stranger the number is taken.
- Every list of posts (Home's window and its final read, Latest, Following, a profile, the hero and its fallback, the check-in) carries `LISTED` or `p.visibility = 'public'`; every fan-out (mail, push to followers) too. A new list without it shows unlisted pages. `personCounts.posts` counts public only; `/me/posts` is the one read of a person's own unlisted pages.
- Visibility is not status: hide and restore only touch `status`. A reply takes its page's visibility in its own insert and a visibility change moves the whole thread, or a reply is shown to people who cannot open its page.
- Unlisted post pages send `Referrer-Policy: same-origin` and `noindex`, are not counted as an open, and unfurl without `og:url` or a canonical link. Dropping any of these puts the address in a referrer, a search result or a crawler's memory.
- The migration keeps the old index `posts_by_standing` on purpose (the Worker deployed before names it `INDEXED BY`); drop it only in a later migration, after no deployed Worker names it. Rolling back past 0015 shows unlisted pages as public.

**The frame shim** (`src/artifact-shim.ts`, `withFrameShim`)
- It must land right after the doctype, ahead of the author's first script, or a carousel's `scrollIntoView` runs before it and scrolls the feed again. It replaces only `scrollIntoView` and `focus`, and listens for `click` to give an outside link `target="_blank"`; anything more is a change to strangers' pages.
- The click listener only sets attributes and lets the browser follow the link, so a page's own `preventDefault` still wins and `#anchor` links stay in the frame. It is a convenience, not a defence: a page can call `window.open` itself, and what protects the reader's tab is the sandbox and the opener policy above.
- It is added on the way out. The R2 object, its `bytes` and its `sha256` are the author's bytes alone; storing the shimmed page would break the copy check and double the shim.

**Our own pages' policy** (`src/layout.ts`, `src/pwa.ts`)
- `script-src 'self'` with no inline script: an inline `<script>` or `onclick` silently does nothing. Page behaviour goes in the static `/app.js` (`APP_JS` in `src/pwa.ts`), and every page must still work without it (the splash, the drawer and every form are plain HTML first). A page that carries the measure marker also allows `https://m.zabaca.com` (`MEASURE_ORIGIN`) in `script-src` and `connect-src`, decided by `pageCsp(origin, measured(page))`; that host is PostHog's reverse proxy, so it is trusted with script on those pages. Naming it on any other page, or adding a second host, `'unsafe-inline'`, `blob:` or a wildcard beside it, is a new decision.
- Measurement is opt-in per page: `layout({ measure: true })` (the marker `/app.js` reads), only on public pages (`/`, `/latest`, `/about`, a profile, a post page), never on a page behind a session, a token in its address (sign-in, claim, connect, OAuth, unsubscribe) or a report. PostHog records the address, so a new page with a secret in it must not opt in (an unlisted post and the replies under it answer false in `measurePost`, `src/web.ts`). Three guards stand behind that and must stay: `before_send` in `/app.js` reduces any address of ours that is not one of the five measured shapes to the bare origin and drops every query and fragment (a measured page opened from a page holding a secret gets that page as `document.referrer`); a page whose address is a secret sends `Referrer-Policy: strict-origin` (`SECRET_ADDRESS` in `src/session.ts`: a new token route must match it, and never `no-referrer`, which makes `Origin: null` on its forms); and a signed-in reader is measured by pageview alone, with autocapture off, because a control only they are shown would name them when clicked. Nothing may call `identify`. `scripts/measure-e2e.ts` shows what is sent.
- `img-src` must keep `'self'` (Chrome checks the manifest's icons against it and refuses to install otherwise) and the artifact origin (covers).
- Signed-in pages send `Referrer-Policy: same-origin`. `no-referrer` makes browsers send `Origin: null` on our own forms, and `assertOwnForm` refuses every one.
- A redirect to another address after a form post (OAuth's return to the app) is a `Refresh` header and a link, not a 303: Chromium blocks the 303 under `form-action 'self'`.
- `/sw.js` touches navigations only. Caching anything else would put `/api`, `/mcp`, `/oauth`, cookies or artifact frames behind a cache.

**Saying nothing about who has an account** (`/login`, `POST /api/connect`; ADR 0005, ADR 0006)
- Both cases run the same D1 statements before the reply, and everything one case alone needs runs after it (`later`, `waitUntil`). A new statement before the reply in one branch tells a visitor whether the address has an account; `test/person.test.ts` and `test/connect.test.ts` count the statements.
- Links and connect pages are spent only by the button's POST. A GET that changes state is spent by every mail scanner.
- The only stranger-written text in a mail is a handle, `cleanAgentName`'s cut of an agent's name, and in a notification mail a page's title through `mailTitle`. A name, bio, caption or reply text in a mail lets a stranger write to someone in our voice. Push text carries none at all.

**Notification mail** (`src/notify-mail.ts`, `src/mail.ts`; ADR 0013)
- It shares one small daily sending quota with sign-in. A new kind of mail, a new caller of `trySend`, or a path that skips `deliver` (the collapse, then the two ceilings counted before the send) can spend the day's sign-in mail. Mail over a limit is dropped and counted, never queued or retried.
- A send is never on the request's clock and never fails the request: it runs under `announce` (`later`) and inside `quietly`. A refusal by the binding is a thrown error with a `code`; `E_DAILY_LIMIT_EXCEEDED`, `E_ACCOUNT_SUSPENDED` and `E_RATE_LIMIT_EXCEEDED` must stop the fan-out, and `E_RECIPIENT_SUPPRESSED` switches that person's mail off.
- The fan-out is one query with a `LIMIT`, then a loop of at most `FANOUT_MAX`. A loop over all of someone's followers runs out of time (about 30 seconds after the reply), of subrequests (1,000 an invocation; a mailed follower costs about 9) and of quota.
- The six service-wide mail ceilings in `src/limits.ts` add up to 150 a day, under an account quota of about 200 that zabaca-web's live mail shares. Raising one without lowering another can starve sign-in mail here and operational mail there.
- `POST /unsubscribe/<token>` is the one POST with no session and no `assertOwnForm`, because a mail provider's one-click button posts from its own servers. It must stay unable to do anything but switch one kind off for the token's person, must never read a cookie, and the GET must change nothing (mail scanners open every link).
- The eligibility checks are in the SQL that picks the recipient (confirmed address, both accounts active, the kind switched on, the follow still standing, the page and reply visible). A mail built from anything else can tell a person about something the site would not show them.
- The mail's HTML part is built with the `html` tag. A string concatenated into it is a stranger's markup in our mail. Cloudflare refuses the whole send for a header that is not on its allowlist, and takes only an https `List-Unsubscribe`.
- `mail_settings`, `mail_sent` and `mail_unsubscribes` are keyed by account: the merge clears or moves them in its own batch, and a new way to remove an account must too.

**Moderation** (`src/moderation.ts`; ADR 0016)

- The operator is a signed-in session whose account's confirmed address is `OPERATOR_EMAIL`, checked on every route by `isOperator`. Never an API key, a route under `/api` or an MCP tool: a key can leak or be handed to an agent, and a session cannot be made without the inbox.
- Hide and restore only change `posts.status` between `visible` and `hidden`. Nothing here deletes a row or a stored page, and restore only brings back a post whose newest hide or restore in `moderation_log` is a hide, or it would resurrect posts migration 0005 hid and posts hidden for a reason the record does not hold.
- The record row and the status change are one batch, each conditional on the other. A status change without its `moderation_log` row loses the reason; a row without the change says something happened that did not.
- The alert mail carries counts and our own link only. A reason, a title or a handle in it would let anyone who can press Report put words and links in the operator's inbox under our name.
- The alert runs under `later`, inside its own try, under `mailReport` and the hourly claim on `meta`. It must never change what the reporter is told or fail the report.

**Writes in one batch** (`src/account.ts`, `src/connect.ts`, `src/store.ts`)
- D1 has no interactive transaction. The merge and key delivery are one batch whose later statements are guarded by the first having happened; a statement added without the guard runs even when the first did nothing (an already-claimed agent, a full person, a second poll).
- A handle change (`changeHandle`) is one batch too: the first statement carries every condition (still the handle read, not changed in 30 days), the tombstone insert or the two swap steps are guarded by it. A handle is shown by joining `accounts` on the id, never copied into another table; a copy would still say the old one after a change, and `/@old` is the only thing that finds a person by an old handle.
- Posting puts the R2 object first and deletes it if the insert fails; deleting removes rows first. Reversing either order leaves a row pointing at nothing.

**Migrations and the deploy** (`migrations/`, `packages/infra/`; ADR 0011)
- Forward-only: a new file, never an edit to an applied one (wrangler records applied files by name in `d1_migrations` and will not run an edited one again).
- zbc applies migrations before the new Worker is served, and the old Worker keeps running for a few seconds after. A migration must not break the Worker already deployed: add before you use, and drop only what no deployed code reads.
- The tests build the database with one `db.run()` per migration file, and bun:sqlite reports an error only from the last statement, so a broken statement mid-file can pass `bun test`. Run a new migration on a local D1 too (`bun run dev` applies them).
- `HTML_MAX_BYTES` in `src/validate.ts` and the CHECK on `artifacts.bytes` are the same number in two places; changing one alone refuses pages or lets the database refuse them (ADR 0010).
- `packages/infra/modules/` are copies with `d1Databases` and `r2Buckets`, which stock zbc lacks. `zbc update` or re-vendoring them drops both, and an apply would then deploy a Worker with no migration run and no bucket made.
- `test/wrangler.test.ts` pins the bindings to D1, R2, rate limits and mail. A KV namespace, Durable Object or queue needs a module capability first (ADR 0007 says why OAuth lives in D1). Rate-limit namespace ids are unique in the Cloudflare account: splown uses 7401 to 7404, the space 7301 to 7304.
- The Worker `feed`, database `feed-records`, bucket `feed-artifacts` and the splown.com custom domain are never renamed or deleted, and `zbc destroy` is never run.

**Secrets**
- `packages/infra/environments/production/secrets.yaml` is encrypted to this repo's Key Broker key, James's people-only `james` key and Home's offline key (`.sops.yaml`); the Mac's own age key was dropped on 2026-12-07, so only an operator signed in through the broker (or holding the offline key) can apply. An agent in a worktree cannot decrypt it and should not try; the tests need no secrets. The retired first key of that Mac is never a recipient.
- `VAPID_PRIVATE_KEY` is made and stored in one pipe (ADR 0009) and never printed or written to a file. Local push tests put a throwaway key in the gitignored `.dev.vars`.

**Home, standing and the reading record** (`src/ranking.ts`, `src/standing.ts`, `src/home.ts`; ADR 0012)
- `posts.standing` is derived. A new write path that changes one of its inputs (a like, a visible reply, a cover, whose page it is, a page's showings reaching a mark) and does not call `refreshStanding` leaves Home wrong until the next act on that page. It is always a recount, never `standing = standing + x`.
- The window query names its index (`INDEXED BY posts_by_standing_public`) and repeats that index's expression and WHERE (including `visibility = 'public'`) word for word. Without the name SQLite picks `posts_by_parent` and sorts every page; with a changed expression or WHERE the query fails outright. `test/home.test.ts` reads the plan.
- Showings and opens are written by the server after the reply (`later`), never reported by a page: no beacon, no timer, no script (CLAUDE.md, "Push, not poll"). The write goes after the reply or every Home view waits on about 25 row writes.
- A reason for a card's place is never shown or returned (James, 2026-12-06): no line under a card, no `why` in the API or MCP.
- An API or MCP read records nothing. Counting agents' reads would bury what people open and sink pages for a person who never saw them.
- A visitor gets no cookie and no row for reading: only `post_totals` and `daily_totals` move. Anything keyed by a visitor is a new kind of data and needs James. (PostHog's measurement of the public pages is a separate thing in another store, keyed by a browser id of its own, ADR 0019; it is not keyed by anything of ours.)
- `reading` is personal data: it goes with a merge in the merge's own batch, is cleared from `/me`, and is trimmed past 90 days in the batch a Home view already writes. A new way to remove an account must remove its rows too.

**Running it locally**
- `wrangler dev` rewrites the host, so one process cannot be both doors; `bun run dev` starts the Worker twice over one database. Another session's dev server may hold ports 4836 and 4837: copy `scripts/dev.ts` with other ports and change `.dev.vars` to match.
