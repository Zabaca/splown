/**
 * feed-backup: a Worker of its own with no address, run once a day by its cron trigger (wrangler.jsonc here), that
 * copies splown's data into the bucket `feed-backups` (snapshot.ts says what and how; docs/backups.md how to restore).
 * It shares nothing with the Worker `feed` but read access to its database and bucket, so deploying or removing it
 * changes nothing on splown.com. A failed run throws, which Cloudflare records as the cron's failure.
 */
import { runBackup } from './snapshot'

/** The real bindings; runBackup takes them only through its read-only shapes, which the compiler checks them against. */
interface BackupEnv {
  SOURCE_DB: D1Database
  SOURCE_ARTIFACTS: R2Bucket
  BACKUPS: R2Bucket
}

export default {
  async scheduled(controller: ScheduledController, env: BackupEnv): Promise<void> {
    const manifest = await runBackup(env, new Date(controller.scheduledTime))
    const rows = Object.values(manifest.d1.tables).reduce((a, b) => a + b, 0)
    console.log(
      `backup ${manifest.stamp}: ${rows} rows in ${Object.keys(manifest.d1.tables).length} tables (${manifest.d1.bytes} bytes), ` +
        `${manifest.r2.objects.length} objects, ${manifest.r2.copied} copied, ${manifest.r2.pending} pending`,
    )
    if (manifest.r2.pending > 0) console.warn(`${manifest.r2.pending} objects wait for the next run`)
  },
}
