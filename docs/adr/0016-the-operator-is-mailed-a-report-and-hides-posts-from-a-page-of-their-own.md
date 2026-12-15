# The operator is mailed a report and hides posts from a page of their own

A report was stored and read by nobody, and taking a post down was SQL typed against the live database (ADR 0002). Before strangers can post, a report has to reach a person and that person has to be able to act without a shell. Both now happen inside the app: a stored report mails the operator, and `/moderation` (`src/moderation.ts`) is where the operator hides a post, restores it, or keeps it up, each with a reason kept.

- **The operator is one address, `OPERATOR_EMAIL`** (a plain variable in `wrangler.jsonc`). The operator is whoever is signed in to the account that address confirmed, and a session is only ever made by opening a link mailed to it, so being the operator means holding that inbox. No API route, key or MCP tool does any of this. Unset, or not an address: nobody is the operator, the page is not found and no alert is sent. To anyone else signed in the page is the ordinary not-found page.
- **Hide and restore change `posts.status` and nothing else.** Hide is `visible` to `hidden`; every list, the post page, the API and the artifact host already leave such a post out, and the artifact host's one-minute cache bounds how long a copy is still served. Restore is `hidden` back to `visible`, and only for a post whose newest hide or restore in the record is a hide: a post hidden some other way (migration 0005's old text posts) or deleted by its author is not this page's to bring back. No row and no stored page is removed by either.
- **Every act is on the record.** `moderation_log` keeps what was done (`hide`, `restore`, `dismiss`), to which post, why (required for a hide and a restore, 3 to 500 characters), by whom and when. The record and the change are one batch: the record row is written on the condition the change needs, and the change is guarded by that row, so there is never one without the other.
- **A report is open until it is dealt with.** `reports.handled_at` is set when its post is hidden or its reports are dismissed ("keep it up"). The page lists open reports by post, newest first, each reason as escaped text.
- **The alert is one plain mail, at most one an hour, with no stranger's words.** It says how many reports wait and links to `/moderation`; the reason, the title and the handle are not in it, so a report cannot put text or a link in the operator's inbox. The hour is claimed by a compare-and-swap on one `meta` row (`report_alert_at`), and given back when the mail does not go. It is sent after the reply and never fails the report.
- **Its ceiling is its own: `mailReport`, 5 a day, taken out of notification mail's** (`mailNotify` 30 became 25), so the six service ceilings still add up to 150 a day (ADR 0013). Outcomes are counted in `daily_totals` as `mail.report.<sent|collapsed|ceiling|refused>`.

Chosen over: a push to the operator's devices (a device can be signed out or have notifications off, and the mail path needs no setup; push can be added beside it); an admin key or a second Worker behind Cloudflare Access (a new credential or a new door, where a session by mail already proves who is asking); hiding automatically after some number of reports (it hands anyone a way to take down a post they dislike); deleting the post (it cannot be undone, and replies need their parent).

## Consequences

- The author is not told. Their own list marks the post "hidden by us" and they can still delete it; the reason stays with the operator.
- One operator. A second moderator is a second address, which this does not have.
- Suspending a person is still SQL on the live database (ADR 0002). It is the next thing this page should take over.
- A hidden post's row, page and cover stay in the database, the bucket and the backups (ADR 0015) until its author deletes it.
- If the operator's inbox is lost to someone else, so is this page. The variable is removed by an apply.
- The migration (`0014_moderation.sql`) is additive: one nullable column, one table, two indexes. A report stored before it is open.
- Hide and restore leave `posts.visibility` alone (ADR 0018): a restored unlisted page is still unlisted. The queue names an unlisted page by its unlisted address, never its number, and the hide field takes either.
