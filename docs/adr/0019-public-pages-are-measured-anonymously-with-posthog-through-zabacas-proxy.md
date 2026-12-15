# Public pages are measured anonymously with PostHog through Zabaca's proxy

James asked for PostHog on splown "like other projects we have", through the `m.zabaca.com` proxy (2026-12-15). The pattern is the Zabaca marketplace's `analytics.js` (games-cars): the official snippet, `api_host` the proxy, `person_profiles: 'identified_only'`, a hostname check so development sends nothing, and every optional product switched off in code. splown differs in four ways, each below.

## What is sent, and what is not

- **Anonymous.** No `identify()`, so no person profile (`$process_person_profile: false` on every event). Nothing names the signed-in person: no handle, name, address or key. The one thing registered on every event is `signed_in`, a boolean from the page's marker, so events can be split into visitors and signed-in people.
- **Events:** `$pageview` and `$pageleave` (page address, referrer, title, browser, OS, screen size, language and time zone, as PostHog records them) and autocapture of clicks (the element's tag, text and attributes, and the chain of elements around it). A random id for the browser lives in `localStorage`, not a cookie (`persistence: 'localStorage'`), so the statements about splown's cookies stay true: the session cookie and the splash preference are still the only two.
- **Off in code**, so a setting in PostHog's dashboard cannot turn it on: session recording, surveys, conversations, product tours, exception capture, dead clicks, heatmaps, web vitals and feature flags. Each either puts text on a page, reads more of it, or loads another script.
- **Kept out of autocapture:** the signed-in person's own header links (`a.me`, whose label is "Your account, @handle", and the bell, whose label carries their unread count) and the reply form (it names them, and a reply is theirs) carry the class `ph-no-capture`. Measured in Chromium: without it a click on the account link sent "Your account, @handle" (`scripts/measure-e2e.ts`). Input values are not read by PostHog by default; nothing else is masked.
- The proxy and PostHog see the request's IP address, as any server does. Whether the project keeps or discards it is the project's own setting, not decided here.

## Which pages

A page says so itself: `layout({ measure: true })` writes `<meta name="splown-measure" content="visitor|signed-in">`, which `/app.js` reads (inline script is refused, so a marker is the only way a page can tell it). The default is off. On: `/` (the splash and Home), `/latest`, `/about`, a profile `/@handle`, and a post page `/p/:id`. Never on: `/me` and everything under it, `/moderation`, `/activity`, `/following`, sign-in and its mailed-link pages, claim, connect and OAuth pages, unsubscribe, report pages, the full-screen view (it has no script), `/offline`, error and not-found pages, or any page whose address carries a token, because PostHog records the address. Never on the artifact host, and nothing is added to an artifact or to the frame shim (`test/measure.test.ts` pins both).

**Unlisted pages are never measured** (ADR 0018): an unlisted page's address is its whole secret and PostHog records addresses. A post page asks through `measurePost` in `src/web.ts`, which answers false for an unlisted post and for every reply under one (a reply takes its page's visibility, so its own page is unmeasured too). The other pages that can show an unlisted address are `/me/posts`, `/activity`, `/moderation`, the report pages, the full-screen view and the artifact host; none is measured. No measured page lists one: Home, Latest, profiles and the splash read only public top-level pages (`LISTED`, `src/posts.ts`), and `test/measure.test.ts` looks for an address of that shape in every measured list page, for the page's author as well as a stranger.

**The referrer.** A measured page can be opened from an unlisted one, and an unlisted page sends `Referrer-Policy: same-origin`, which hands the full address to our own pages: `document.referrer` on the next page is `https://splown.com/p/<key>`, and PostHog sends that as `$referrer` and in the session's entry referrer (seen in Chromium: `scripts/measure-e2e.ts` opens a public page from an unlisted one). `/app.js` therefore passes every event through `before_send`, which rewrites `/p/<22 characters>` to `/p/unlisted` in every string of the event (referrers, links' `href` in autocapture), so a key cannot be sent from any property. The same pass would hide an address that a measured page printed by mistake.

## Only on the production origin

`/app.js` starts it only when `location.origin` is `https://splown.com` (the test pins that this is `APP_ORIGIN` in `wrangler.jsonc`). `bun run dev`, the tests, the `workers.dev` host and any preview send nothing and load nothing from the proxy.

## Why the policy grew by one origin

The page policy was `script-src 'self'; connect-src 'self'` (ADR 0002, point 5). PostHog's `array.js` and the pieces it loads on demand are scripts, and events go out by `fetch` and beacon. Both directives gained exactly `https://m.zabaca.com`: no `'unsafe-inline'`, no `'unsafe-eval'`, no wildcard, no `blob:`, no posthog.com host. Checked in Chromium under the real policy: `array.js` runs, a pageview and a click are sent, and no violation is reported; with the features above off nothing else is loaded, so no `worker-src`, `img-src` or `frame-src` change was needed.

The policy is one function (`pageCsp`) for every page, so private pages also allow the proxy. It does nothing there: with no marker `/app.js` loads nothing from it, and the test counts the origin in the header, twice, and in no other directive. A private page that opened a hole to the proxy would need the origin to be hacked and a page of ours to be injected, which the rest of the policy still prevents. Trusting `m.zabaca.com` with script on every page of the app is the real cost: whoever can change what that host serves can run script as splown.com on every page, signed-in ones included. That is Zabaca's own proxy (James's call); it is why the allowance is exactly one origin.

## Why in `/app.js`

The loader is in `/app.js`, not a second file, because every page view already fetches `/app.js` and another file would be another billed Worker request per view (`CLAUDE.md`, "Push, not poll"). It adds about 4 KB to that one file, and nothing to a page without the marker. Nothing polls: PostHog sends when something happened (a batch about three seconds after, and a beacon on leaving), never on a timer of its own, and feature flags, which would be a request at load, are off. The requests go to the proxy, not to our Worker.

## Consequences

- Statements that were true of splown's own records stay true of them, and are now said to be about those: a visitor "adds no row and no cookie" to splown's database (ADR 0012); PostHog's record of a visit is its own, anonymous, and not the reading record, which is only a signed-in person's Home and is still cleared from `/me`. `/about` says in one line that pages are measured anonymously.
- The own-profile and post pages of a signed-in person are measured as `signed_in: true` with the page's address, so a profile view could be read as that person's own; nothing joins an address to a person otherwise.
- Account deletion, when there is one, does not reach PostHog: its events hold no account id, so there is nothing of a person's to delete there.
- The project key is write-only and ships in every page, so it is in the code (`MEASURE_KEY`, `src/pwa.ts`), not in sops.
- `scripts/measure-e2e.ts` is the real-browser check (README, "Run it"): it answers `https://splown.com` from the local Worker and every event sent to the proxy itself, so running it adds nothing to the project.
