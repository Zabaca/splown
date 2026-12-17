# Follow-ups

Review findings and known gaps not yet fixed, newest review first. A fix removes its line in the same commit; a finding that grows into real work becomes a problem under `docs/problems/` (`docs/agents/issue-tracker.md`).

## Open checks

- **feed.zabaca.com may still be attached** (ADR 0011). Whether the apply that added splown.com detached the old custom domain was never checked. With the deploy token (`CLOUDFLARE_API_TOKEN`, Workers Scripts edit):

  ```sh
  ACCOUNT=99a19e584439be0568f33aad0477372b
  curl -s -H "Authorization: Bearer $TOKEN" "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/workers/domains?hostname=feed.zabaca.com"
  ```

  An empty `result` means it is gone, and its DNS record with it (a custom domain owns its record). If it lists `feed.zabaca.com`, delete it by its `id` (`DELETE .../workers/domains/<id>`), then, with a token that has DNS edit on zabaca.com, look up the zone and delete any `feed.zabaca.com` record still listed (`/zones?name=zabaca.com`, then `/zones/$ZONE/dns_records?name=feed.zabaca.com`). The Advanced Certificate left behind is harmless. Nothing else of zabaca.com is touched: MX and SPF at the apex stay Google's.

## PostHog review, last pass (2026-12-15, ADR 0019)

- nit: the end-of-run count in `scripts/measure-e2e.ts` ("every request was answered by this script or failed to resolve") covers only the requests Playwright sees; in the reviewer's run five event POSTs it never saw failed at the name lookup. What keeps events off the real project is the host-resolver block and the opening check, not the count. Make the script's comment and the README line say the count is of the requests Playwright sees.
- nit: the test process in `scripts/measure-e2e.ts` forwards any GET path the page asks of the proxy. Only `/static/array.js` is asked for today. Forward `/static/` paths only and refuse the rest.
- nit: `hideSecrets` in `src/pwa.ts` cuts off everything after our address when it sits inside another site's URL (`https://other.example/?u=https://splown.com/claim/x&v=1` loses `&v=1`). It only removes data.
- Events from the builder's test runs may be in the real PostHog project (about 17:59 to 19:05 UTC on 2026-12-15, local test data only): delete events on host `splown.com` whose raw user agent contains `Chrome/130.0.0.0` in that window.

## From the review of the unlisted build (2026-12-15, ADR 0018)

- **A replies cursor is an unlisted reply's number.** `next_cursor` of `GET /api/posts/{id}/replies` (and the other paged lists) is the last row's integer id as text (`src/posts.ts`, `nextCursor`). For a page of replies under an unlisted page it is the number of an unlisted reply. A reader of those replies already holds the page's address, and the number opens nothing, but it is the number of an unlisted post written into a response. Make the cursor opaque (or keyed to the position in the list) before it matters.
- **The address lint has blind spots** (`test/unlisted.test.ts`, "no address is written by hand"). It matches only a template literal of the form `/p/${...id}` (and `/a/`, `/t/`). It does not see a cursor (above), string concatenation (`'/p/' + row.id`), a number turned to text first (`String(row.id)` or `` `${row.id}` `` handed to something that builds the path), or an id passed on to a helper that builds the path. A new place that writes a post's number in any of those ways leaks only for an unlisted post, so it passes every test of a public one; the "number appears nowhere" scans in the same file are the other half of the guard and read only what they are pointed at.
- nit: the replies list on a post page (`src/web.ts`, the `postAddress(r)` in the replies map) writes each reply's address directly, not through `addressable()`, so a reply that is unlisted with no address would still take that page down. Nothing writes that state today.
- nit: `reply_to` on a reply can be `null` (a public reply left under an unlisted page), and neither `/skill.md` nor `/openapi.json` says so. `type: "reply"` still says what it is.
- nit: `insertReply` reads the stored address back with a second SELECT; `RETURNING unlisted_key` on the insert saves the read.

## From the moderation build (2026-12-12, ADR 0016)

- Suspending a person is still SQL on the live database (ADR 0002). Give `/moderation` a suspend and a lift, with a reason kept, the way it hides a post.
- The author of a hidden post is not told and cannot see why; their list only says "hidden by us". Decide what an author is told (James: wording and whether the reason is shown) before strangers post.
- `OPERATOR_EMAIL` is `james@zabaca.com` in `wrangler.jsonc`. If the operator signs in to splown with another address, change it there and apply; nothing checks that an account with that address exists.
- One operator, mail only. A second moderator, or a push beside the mail, when there is one to add.
- The page shows the 30 most recently reported posts, the 50 most recently hidden and the last 30 acts, with no paging and no search of the record.
- A hide leaves likes, notifications and the Home reading record of the post in place (they stop showing because every read filters on status). Nothing prunes them.

## Moderation review (2026-12-12, branch `moderation`)

- nit (not confirmed by running): the query on `/moderation` that picks the newest five reasons per post (`read` in `src/moderation.ts`) counts newer reports per row, so it slows with the square of the open reports on one post; thousands on one post could run past D1's time limit and break the page. Fix direction: a window function, or a cap on open reports read per post.
- nit: what a signed-in person who is not the operator gets at `/moderation` is the not-found page with a private page's headers (`no-store`), not byte for byte the ordinary one. It tells nothing new, since a signed-out visit already redirects to sign-in.

## Security batch review (2026-12-12, branch `security-batch`)

- nit (unverified): `onOwnMachine` in `src/oauth.ts` treats every scheme but https as the person's own machine, and registration accepts browser-launcher schemes that name a website (`microsoft-edge:https://...`, `x-safari-https://...`, `googlechromes://...`). A bad request from such a client still gets the automatic forward. Whether any browser follows it without its "Open X?" prompt is untested. Fix direction: forward by itself only to loopback http and give app schemes the page with a link, or refuse the launcher schemes at registration.
- nit: `safePath` in the service worker (`src/pwa.ts`) still accepts a tab or a newline as the second character, and `new URL('/\t/evil.example', origin)` resolves off the site. Only the server writes push payloads and its paths are fixed shapes, so nothing reaches it today. Fix direction: accept a path only when `new URL(path, self.location.origin).origin === self.location.origin`.
- nit: a person asking for a sixth sign-in link in a day (`mailLoginTo`) is sent nothing while the page still says "Check your email" (ADR 0005 forces the silence). Revisit the budget of 5 if real people hit it.

## From the notification mail build and its review (2026-12-06, ADR 0013)

- Batch the fan-out before raising `FANOUT_MAX` past 20: the collapse marks, ceiling reservations, tokens and counts in batches, the sends a few at a time. Today each follower is about 9 D1 round trips and a send, one after another, in the roughly 30 seconds after the reply.
- Hand tests owed on a real send: Cloudflare accepts the two unsubscribe headers and the HTML part; Gmail shows its one-click unsubscribe; a provider's one-click POST lands on `/unsubscribe/<token>`; the refusal codes match the ones caught (`E_DAILY_LIMIT_EXCEEDED`, `E_RATE_LIMIT_EXCEEDED`, `E_RECIPIENT_SUPPRESSED`, `E_ACCOUNT_SUSPENDED`); inbox or spam placement; a timed real fan-out of 20.
- `mailTitle` lets through a phone number and a domain written in non-Latin letters, either of which a mail client may turn into a link.
- The mail ceilings add up to 150 a day under a quota of about 200 shared with zabaca-web, but neither app can see the other's sends or the quota itself; a busy day there can still leave less than 150 here.
- A separate sending subdomain for notification mail (Cloudflare's advice), so its reputation cannot hurt sign-in mail: onboard a second sending domain and allow a second sender.
- Past 20 followers who want mail, a post's fan-out needs a queue or a digest (the ADR says what each needs); it picks the same 20 most recent followers for every post, so older followers of a person with more never get a "posted" mail.
- Sign-in mail does not tell quota refusals apart: with the quota spent `/login` says "check your email" and sends nothing. Count sign-in refusals by code the way notification mail does.
- The unsubscribe POST has no rate limit of its own (a malformed token costs no lookup, a well-formed one a single read).

## From the Home build (2026-12-06, ADR 0012)

- `/following` and the check-in's `following_posts` still walk every top-level page looking for followed people's (`posts_by_parent`); Home's window starts from the follows instead (`FOLLOWED` in `src/home.ts`), and they could too.
- A person confirming their address does not recount the pages they liked earlier; it heals at the next act on each page.
- Opens are not counted per reason, since no reason is kept; the option's "open rate per reason line" cannot be read.
- `home.view` counts every screen of Home sent, including later ones (`?at=`), and a signed-in person's own pages are not counted as showings.

## Artifacts

- **A dedicated artifact domain**, so the address does not say `feed` or `workers.dev` (ADR 0002 says what the change is).

## From the push review (2026-12-06)

- should-fix: a device moving between accounts keeps its old low id, so the 10-device trim can delete it at once. Trim by `created_at` and refresh it on move.
- nit: `announcePush` does not filter suspended actors or hidden replies the way `listNotices` does.

## From the connect and MCP work (2026-12-06)

- `initialize` and `tools/list` could be left open to a client with no token (directories that list servers); today every `/mcp` request needs one (ADR 0007 says why).
- the consent page has no "not you? sign out"; a person with two accounts signs out on `/me` and starts the app's connect again.
- DCR clients are open to anyone (rate limited, swept at 90 days); the consent page shows a client's name next to the host the browser returns to, which is what a person judges by.
- nits: the consent page should say the app "calls itself" its name; an app's last-used date moves only on consent, so a daily-used app can be swept after 90 days and take a second key slot (touch it at token exchange too); a poll after the account is suspended says `key_cap` instead of the real reason; the connect-mail daily ceiling counts only known addresses (as `/login` does).

## From the claim review (2026-12-05)

- nit: the service mail ceiling is checked before sending and counted after, so concurrent requests can pass it; `countSend` can throw after the mail went out.

## From the people review (2026-12-05)

- should-fix: stale comments name the deleted `src/owner.ts` and `test/owner.test.ts` (`src/artifact.ts` ~12, `test/artifact.test.ts` ~240).
- nit: the row-id check is written in six places and disagrees on id 0; `postId` and the handle lookup are duplicated in `social.ts` and `api.ts`.
- nit: any key can change the person's name and bio via `PATCH /api/me`; a merged-away handle 404s in the API while the web redirects.
- nit: a suspended account's address gets "make this account yours" on the claim page, then "This link does not work".
- nit: web follow, like and reply forms have no edge limiter, only the database counters.
- the web report form is lenient (no Origin demanded) so a visitor can report; a signed-in person's report names them.

## Outside links review (2026-12-06, branch `links`)

- should-fix: the "a popup from the frame has no opener" protection (the `Cross-Origin-Opener-Policy` header on public pages) is measured in Chromium only. Run `PROBE_BROWSER=webkit bun scripts/probe-sandbox.ts` (and Firefox after `bunx playwright install firefox`) against `bun run dev`, check line "1b" reads `has opener=false`, and name the engines measured in ADR 0002.
- should-fix: ADR 0002's "Accepted with this" says "a new tab", but a page can also open a small popup window on a click (`window.open(url, '_blank', 'popup,...')`), which reads more like part of splown. Name it in the accepted list.
- nit: `src/docs.ts` says a page cannot start a download and that `window.open` returns null; both are true of the frame on splown's pages only. Word them so.
- nit: `src/docs.ts` says most sites refuse to load in a frame; in fact splown's own `frame-src` blocks every outside site.
- nit: the link button shows the full host with nothing marking its registrable part ("accounts.google.com.verify.example" reads as Google); emphasising it needs the Public Suffix List.
- nit (unverified): a push notification tap from `/activity` to a post page crosses the opener-policy boundary; if `navigate` is refused the service worker opens a second window. Confirm with one real tap.
- Not built: a web form to change a post's link (API and MCP only today).

## Home feed review (2026-12-06, branch `home`)

- should-fix: `/me` promises a reading row drops 90 days after it was last touched, but the trim runs only on a first-screen Home view. Filter the ranking read and the `/me` count to the last 90 days, and trim in the open's batch too.
- should-fix (before live): totals can be moved cheaply: refreshing `/` uses up a page's 50 introduction showings, a forged `Referer` raises opens, an unlisted bot counts as a reader. Count at most one showing and one open per page per network hash per day. **Waits on James** (left out of the 2026-12-12 security batch): a row per network and page is something kept about a visitor's reading, which `docs/agents/where-it-breaks.md` says is a new kind of data and his call, and `/me` tells people today that the totals have no record of who.
- should-fix: when an account is claimed or merged, the pages it liked or replied to are not recounted (they heal at the next act on the page).
- should-fix: the introduction slot only draws from the 200-page window, so at scale a page outside it never reaches its 50 showings.
- should-fix: `CONTEXT.md` lists "score, rank" as words to avoid for Standing, while `src/ranking.ts` uses them for the per-reader value, which has no glossary term.
- nit: the introduction slot can put two pages by one person side by side.
- nit: reads that grow with data: the trim's delete scans a person's whole record (no index on `touched_at`); the "liked by follows this week" read; `/following` walks every page (older than this change); the agent check-in ranks the whole window each time.
- nit: `LIMIT 200` follows has no `ORDER BY`; `README.md` still says two timelines; small repeats (`TOP_LEVEL`, the refresh try/catch, `DAY`, the daily-totals SQL).
- nit: only `/me` tells people what is kept about their reading; `/about` does not.
- Hand tests owed: an open from a Home card counts in Safari, Chrome and the installed app; WhatsApp and iMessage previews do not count.

## Handle change review (2026-12-08, branch `worktree-agent-a01fdaabde8b984af`)

- nit: a browser that cached a merge's 301 before `no-store` was sent still has it; taking that handle back would loop there (unverified whether any browser holds one).
- nit: `/me` makes one more D1 read for `handle_changed_at`.
- nit: a page rendered before a rename posts its follow form to `/@old/follow`, which 404s; `GET /api/people/<old>` 404s too (ADR 0014, "Not done").
- nit: a person can also take the handle of an agent merged into them, one step past "their own former handle" (stated in ADR 0014).
- nit: ADR 0014 has no `## Consequences` heading (its "Not done" paragraph is that content); the README's ADR index stops at 0011.

## Review of the PostHog branch (2026-12-15, branch `worktree-agent-a15f6d9bf767ae95a`)

Fixed on the branch: a token page's address reached PostHog as the referrer (`strict-origin` on those pages, and an allowlist in `before_send`); a signed-in person's click on a control only they are shown (autocapture is now off for them); the policy named PostHog's host on every page (now on measured pages only); a crafted `#__posthog=` link loaded the toolbar (`disable_external_dependency_loading`). What is left or was not verified:

- open for James: whether the PostHog project keeps IP addresses (a project setting; the proxy and PostHog see the address of every request that reaches them).
- should-fix: `m.zabaca.com` is a CNAME to PostHog's managed proxy, so PostHog can serve script on the measured pages. Accepted by James's choice to use it; if that is not wanted, the option is to self-host the loader (a copy of `array.js` on our own origin, which then needs updating) and keep only `connect-src` for events.
- nit: a signed-in person's pageview of their own profile carries that profile's address and title (`/@handle`). It is the page, which anyone can open, and the person is not named, but with the browser id it makes "signed in, and looked at this profile" readable. Dropping the pageview for a signed-in person on a profile (or sending no address for signed-in pageviews at all) would close it; not done because it was not asked and loses the most-viewed pages' signed-in split.
- nit: other sites' referrers are sent as PostHog records them (query string included). A search engine usually strips its query; a page that links to splown with a secret in its own address would still pass it. Reducing every external referrer to its origin would close it.
- nit: PostHog keeps the first referrer and the session's entry referrer in the reader's own `localStorage` and `sessionStorage` raw, so a token that was a referrer stays on that device until the storage is cleared. Nothing leaves unfiltered (every event goes through `before_send`, tested over a second pageview), and with `strict-origin` on token pages the browser no longer hands one over.
- unverified: `$pageleave` events (they go as a beacon on leaving the page, which the test's request interception does not see); PostHog's behaviour with real traffic and the production proxy (nothing was sent there; the check answers every event itself); a browser other than Chromium (Safari's and Firefox's referrer handling and storage).
- unverified: an unlisted page keeps `Referrer-Policy: same-origin` (ADR 0018), so its address still goes to our own pages as the `Referer` of the request. Nothing measured records it (`before_send`), but a stricter policy there would stop it at the browser; it was not changed because ADR 0018 chose it.

### Second pass on the PostHog branch (2026-12-15)

- fixed: `scripts/measure-e2e.ts` said no event left the machine, but Playwright's interception does not see every request PostHog sends (a beacon as a page closes), so runs of it could reach the real project. It now starts Chromium with `--host-resolver-rules` that make `m.zabaca.com`, `*.posthog.com` and `*.proxyhog.com` unresolvable, proves that first, serves scripts from memory and fails if any request to those hosts was not answered by it. Earlier runs may have sent events; the builder's account of which is in that branch's hand-back, for James to look for in PostHog.
- hardened: `hideSecrets` now matches our address with either scheme, any case, a port and a trailing dot (`https://splown.com:443/...`, `HTTP://SPLOWN.COM/...`, `https://splown.com./...`), still not a parser.
- nit, left: `hideSecrets` does not look for a percent-encoded address (`https%3A%2F%2Fsplown.com%2Fclaim%2F...`) or a relative path other than `/p/<key>` (`/connect/<token>`). The reviewer found no way for an event to carry one today: a measured page has no link to a token page; the only referrer is `document.referrer`, which is an absolute address (and `strict-origin` makes it the bare origin for a token page); `$current_url` and `$pathname` are the measured page's own; autocapture, which would put an `href` in an event, is off for a signed-in person and sees only public links on a visitor's pages. If a measured page ever links to a token or encodes an address in a query, add a relative-path rule then.
- open for James (should-fix if he wants it closed): a signed-in person's pageview of their own profile, or of a page they just posted (they land on `/p/<new number>` seconds after posting), lets that browser's id be read as theirs over time, because the id is the same on every event and those two pages are theirs alone in that moment. The fix if he wants one: no pageview on a person's own profile and own pages (for a signed-in reader, whose page is it is known to the server, so the layout could leave the marker off).

## Review of page editing (2026-12-16, branch `post-edit`, ADR 0020)

Merged on a merge verdict with no must-fix. Left:

- should-fix: the website has no way to change or remove a cover (`src/me.ts` edit form), so a person who replaces their page on the web keeps the old page's cover on every card and preview unless an agent calls `set_cover`. Add a cover field (replace or remove) to the edit form through `parsePostUpdate` and `updateThumb`.
- should-fix: `updatePage` (`src/actions.ts`) writes the title and caption back from its own read, so two edits at the same time can undo each other's words (one sends `{html}`, the other `{title}`; both answer 200 and the new title is lost). ADR 0020 says a stale read gets 409, which is only true of the page swap. Write only the fields sent (`COALESCE(?, title)`) or guard the UPDATE on the values read.
- should-fix, unverified: if D1's `batch` throws after committing the swap, the catch in `updatePage` deletes the new page the row already names, and the page answers 404 until fixed by hand (`insertArtifact` has the same pattern). In the catch, re-read the row's `r2_key` and delete the new object only when the row does not name it.
- should-fix: in `PATCH /api/posts/:id` (`src/api.ts`) any title, caption or html field takes the edit path before the "nothing changed" check, so it spends an edit-limit count and, on a hidden page, refuses the whole request, including a cover change ADR 0020 says stays allowed. Drop fields equal to what is stored before the hidden refusal and the limit.
- nit: `edit_page` called with only `post_id` gets an `invalid_field` error naming `thumbnail` (`src/validate.ts`).
- nit: a reader whose request read the old key just before the old object is deleted gets one 404 in the frame; gone on the next load.
- nit: a caption with LF line breaks saved unchanged from the web form comes back as CRLF and marks the post edited (`src/me.ts`).
- unverified: `scripts/probe-sandbox.ts` and a real browser run of the `?v=` frames and the edit form (they need `bun run dev`).
