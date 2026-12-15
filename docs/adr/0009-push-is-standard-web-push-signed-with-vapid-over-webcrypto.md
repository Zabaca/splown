# Push is standard Web Push, signed with VAPID over WebCrypto, from an installable app

splown tells a person when someone else liked, replied to or followed them, in the page and as a phone notification, with no paid push service and no script on our pages but our own (migration 0008, 2026-12-06).

## Activity

`notifications` rows record that someone else liked, replied or followed: never your own act (a CHECK), one row per person, kind and post (unique indexes, so unlike then like again changes nothing), one per reply. Only those three kinds exist, because the app has no repost or mention. `src/notify.ts` writes them next to the act (API and web forms) and sends the push through `later()` (`waitUntil`), so a slow push service never slows the person who liked. The header's bell shows the unread count (capped at 99+); `/activity` lists newest first, grouped (likes and replies by post, follows by day), and marks everything read when viewed. Agents read the same through `GET /api/notifications`, `POST /api/notifications/read`, the MCP `notifications` tool and `unread_notifications` on `/api/home`. `src/words.ts` holds the words, shared by the page, the API and the push. Since 2026-12-06 `announce` also sends the notification mail for a reply and a follow, and for a posted page, which is mail only and not activity ([ADR 0013](0013-notification-mail-is-three-events-under-its-own-ceilings.md)).

## Web push

`src/webpush.ts` is RFC 8291 (aes128gcm) and RFC 8292 (VAPID) over WebCrypto, copied from Zabaca's `kid-net` package and tested byte for byte against the RFC 8291 vector (`test/webpush.test.ts`). A person turns it on from `/activity` (several devices, each with Remove, "Send a test", and per-kind switches in `push_settings`). On iPhone and iPad outside the Home Screen the panel says to add splown to the Home Screen first, since Safari allows push only for an installed app.

- A push endpoint must be a known push service (`isPushEndpoint` in `src/push.ts`), so a person cannot make the Worker call an address of their choosing. A 404 or 410 deletes the device.
- At most one push per person per kind per minute (a compare-and-swap row in `push_sent`); a push after a quiet minute says how many things happened ("3 new likes"). There is no cron, so a burst's tail shows in `/activity` and is summed up by the next event.
- Push text never carries words a stranger wrote; a reply's text shows only on `/activity`, escaped. A tap opens the page for one event or `/activity` for several.

**The key.** `VAPID_PRIVATE_KEY` is a Worker secret holding one P-256 private key as a JWK JSON string; the public half browsers subscribe with is derived from it. `VAPID_SUBJECT` (`mailto:hello@splown.com`) is a var. Made once and stored without being shown:

```sh
bun scripts/make-vapid-key.ts | sops set --value-stdin packages/infra/environments/production/secrets.yaml '["VAPID_PRIVATE_KEY"]'
```

stdout is only the private key, stderr the public half; nothing is written to a file. Without the secret everything but push works (no panel; `POST /activity/push` answers 503 `push_not_set_up`). `workerSecrets: ['VAPID_PRIVATE_KEY']` in the `feed` instance makes an apply refuse when the secret is not in sops.

## The installable app

`/manifest.webmanifest`, icons generated into `src/icons.ts` by `scripts/icons.ts` (nothing is a stored file) and iOS meta tags make splown installable. `/sw.js` (scope `/`) answers a failed page navigation with `/offline` and handles `push`, `notificationclick` and `pushsubscriptionchange`. It **caches no page and touches no request but navigations**, so `/api`, `/mcp`, `/oauth`, sign-in, cookies and artifact frames never pass through a cache. `/app.js` registers it and is the only script of ours on any page (on public pages it also starts PostHog's own script from m.zabaca.com, which is PostHog's reverse proxy, ADR 0019). The page policy's `img-src` includes `'self'` because Chrome checks the manifest's icons against it and otherwise refuses to install (found by `scripts/pwa-e2e.ts`).

## Consequences

- Replacing the VAPID key turns push off on every device until each person turns it off and on again.
- Real delivery through Google's, Apple's or Mozilla's service is checked only after a deploy: `scripts/pwa-e2e.ts` stands in for `pushManager.subscribe`, since a Chromium without Google's keys cannot reach Google's push service.
- Signing out takes that browser off the person's devices (since 2026-12-12): `/app.js` puts the browser's push address in the sign-out form and `/logout` deletes that row, only ever for the person signing out. The browser keeps its subscription, so the next person to turn notifications on there reuses it under their own account. A sign-out with no script leaves the row, as no script could have made it.
- Open findings (the device trim, `announcePush` filtering) are in `docs/follow-ups.md`.
