# A Worker of its own backs the data up daily into its own bucket

The database `feed-records` and the bucket `feed-artifacts` had no copy but two hand exports (ADR 0011), and R2 keeps no versions, so a page deleted by a bug or a bad command was gone. The backup is a second Worker, `feed-backup` (`backup/`), with no address, run by a cron at 09:17 UTC, that reads both and writes into a bucket of its own, `feed-backups`: the database as one SQL file a day (`d1/<stamp>.sql`, in the shape of D1's own export, every table read in one batch so the file is one moment) and every live object copied once into a mirror (`r2/<key>`) that never deletes, with a manifest per run. It is declared beside `feed` as the zbc instance `feed-backup` (`packages/infra/environments/production/feed-backup.ts`), whose apply only creates `feed-backups` and deploys the new Worker.

Chosen over: D1 Time Travel alone (30 days, restores in place over the live database, and is lost with the database; it stays the first tool for a bad migration); a job on Home's cluster calling the export API (it would hold a Cloudflare token outside this repo and depend on a box splown does not deploy); a fetch-triggered export in the `feed` Worker (a write path and a new door on the live Worker). A separate Worker cannot change what `feed` serves, needs no secret, and is removed by deleting one Worker.

## Consequences

- The backup only reads the live data: its database calls go through `readOnly` (SELECT and PRAGMA table_info only) and the live bucket is typed list and get. D1 has no read-only binding, so this is the code's promise, pinned by `test/backup.test.ts`.
- The backups live in the same Cloudflare account. They survive a dropped table, a bad migration, a deleted database or deleted objects, not the loss of the account. A copy off Cloudflare is a later step.
- The mirror keeps a page its author deleted, indefinitely. Before splown has outside users, the privacy page has to say how long a deleted page stays in backups, or the mirror gets a pruning rule.
- One run copies at most 300 objects and reads every table into memory in one batch. Both are far above today's size (tens of rows and objects); when the database nears tens of megabytes, move to D1's export API.
- Nothing tells anyone when a run fails, except Cloudflare's record of the cron and the Worker's logs. The restore procedure (`docs/backups.md`) starts by reading `latest.json`'s date.
- Restoring is `scripts/restore-backup.ts`, which only fills an empty database and only adds missing objects; `docs/backups.md` says which step fits which loss.
