import { cloudflareModule } from '../../modules/cloudflare'

/**
 * feed-backup: splown's daily backup (docs/adr/0015; restoring is docs/backups.md). A Worker of its own, `feed-backup`
 * (backup/wrangler.jsonc, code in backup/), with no address, run by a cron at 09:17 UTC. Each run writes the D1 database
 * `feed-records` as a SQL file and copies every new object of the R2 bucket `feed-artifacts` into the R2 bucket `feed-backups`.
 *
 * WHAT AN APPLY DOES, and why it cannot break splown.com:
 *   - creates the R2 bucket `feed-backups` by name if it is missing (never deleted, like every bucket this module names);
 *   - deploys the Worker `feed-backup` with its cron trigger, bound to `feed-records` and `feed-artifacts` BY NAME. It does
 *     not create, migrate or change either: `d1Databases` is empty here (the `feed` instance owns that database and its
 *     migrations), and `feed-artifacts` is not in `r2Buckets`. The backup's code only lists and reads them
 *     (backup/snapshot.ts `readOnly`; the live bucket is typed list and get).
 * It touches neither the Worker `feed`, nor its routes, vars or secrets, nor any row or object. No secret, no Access.
 * Removing this file stops nothing by itself (zbc keeps no state); deleting the Worker is `wrangler delete --name
 * feed-backup`, and the bucket of backups is never deleted by any apply.
 *
 * Deploy: bunx @zabaca/zbc apply production feed-backup (this instance alone; the operator, on James's Mac).
 */
export default cloudflareModule.instance({
  name: 'feed-backup',
  config: {
    workdir: '.',
    wranglerConfig: 'backup/wrangler.jsonc',
    accountId: '99a19e584439be0568f33aad0477372b',
    // Created by name if missing, before the deploy that binds it; never deleted.
    r2Buckets: ['feed-backups'],
  },
})
