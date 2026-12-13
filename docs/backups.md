# Backups and restoring

The Worker `feed-backup` (`backup/`, [ADR 0015](adr/0015-a-worker-of-its-own-backs-the-data-up-daily-into-its-own-bucket.md)) writes into the R2 bucket `feed-backups` once a day at 09:17 UTC:

| Key | What |
|---|---|
| `d1/<stamp>.sql` | the whole database `feed-records`: schema, rows, `d1_migrations`, AUTOINCREMENT counters |
| `r2/<key>` | a copy of the live object `<key>` of `feed-artifacts` (a page or a cover); never deleted |
| `manifests/<stamp>.json` | that run: row count per table, every live object with its size, how many were copied and how many wait |
| `latest.json`, `index.json` | the newest manifest; every stamp so far |

A stamp is the run's UTC time, `2026-12-13T091700Z`.

## Credentials

Every command below runs from the repo root on James's Mac, with the deploy token, which can read and write D1 and R2:

```sh
export CLOUDFLARE_ACCOUNT_ID=99a19e584439be0568f33aad0477372b
export CLOUDFLARE_API_TOKEN="$(bunx @zabaca/zbc secret get production CLOUDFLARE_API_TOKEN)"
```

Never print the token.

## First, see what the backup holds

```sh
bun scripts/restore-backup.ts show            # the newest run
bun scripts/restore-backup.ts show <stamp>    # one run
```

If the newest stamp is more than a day old, the backup has stopped: read the `feed-backup` Worker's cron events and logs in the dashboard before trusting it.

## Pick the step for the loss

- **A bad migration or a bad write, the database still there, within 30 days:** D1 Time Travel restores `feed-records` in place, to the minute (`bunx wrangler d1 time-travel info feed-records`, then `... restore feed-records --timestamp <time>`). It overwrites the live database, so it is James's word first. The daily file is for older losses, a deleted database, or a copy to look at.
- **To look at or compare old data, or rehearse:** restore into a new database. Nothing live is touched.
  ```sh
  bunx wrangler d1 create feed-records-restore-<stamp>
  bun scripts/restore-backup.ts d1 <stamp|latest> feed-records-restore-<stamp>
  ```
- **`feed-records` itself was deleted:** recreate it EMPTY by name, restore into it, then apply. Do not run `zbc apply` first: it would create the database and run every migration, and the restore refuses a database that has tables. The file carries `d1_migrations`, so the next apply runs only migrations newer than the backup.
  ```sh
  bunx wrangler d1 create feed-records
  bun scripts/restore-backup.ts d1 <stamp|latest> feed-records
  bunx @zabaca/zbc apply production feed
  ```
  A new database has a new id; the Worker binds by name, so the apply rebinds it.
- **Pages or covers lost from `feed-artifacts`:** put back the objects that run saw. Only missing keys are written; an object already there is left as it is.
  ```sh
  bun scripts/restore-backup.ts r2 <stamp|latest> feed-artifacts
  ```
  An object deleted on purpose (a page its author deleted) after that run comes back too, as an unreferenced object nothing serves.

Every step except Time Travel only adds: `d1` refuses a database with any table, `r2` never overwrites or deletes. Each checks itself: `d1` compares every table's row count with the manifest, `r2` checks each object's size.

## Rehearse on a local copy

The script runs against wrangler's local state with `--local --persist-to <dir> --config <file>`. Locally a database bound with no id is stored under its BINDING name, so a local `feed-backup` reaches the `feed` Worker's local database only with `"preview_database_id": "DB"` on its `SOURCE_DB` entry, in a copy of `backup/wrangler.jsonc` (never in the real one).

1. `bunx wrangler d1 migrations apply feed-records --local --persist-to <dir>`, then run the site over it (`bunx wrangler dev --persist-to <dir>`) and post through the API.
2. Stop it, run the copied backup config with `bunx wrangler dev --config <copy> --persist-to <dir> --test-scheduled` and open `/__scheduled`.
3. Restore with a config that names `feed-records-restore` and the buckets, and compare.

Run 2026-12-12: 53 rows in 27 tables and 2 pages, backed up and restored this way into an empty database and an empty bucket; every table's rows, the schema and both pages came back identical, a second `d1` restore was refused (not empty), and a second `r2` restore wrote nothing (both present).
