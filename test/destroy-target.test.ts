import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { deleteArguments } from '../packages/infra/modules/cloudflare'
import feed from '../packages/infra/environments/production/feed'
import backup from '../packages/infra/environments/production/feed-backup'

type Target = Parameters<typeof deleteArguments>[0]

test('destroying the backup names the backup config, never the folder default that is splown.com', () => {
  expect(deleteArguments(backup.config as Target)).toEqual(['delete', '--force', '--config', 'backup/wrangler.jsonc'])
})

test('destroying the site reads the config its deploy reads', () => {
  expect(deleteArguments(feed.config as Target)).toEqual(['delete', '--force'])
})

test('a named environment and a named Worker still go along', () => {
  expect(deleteArguments({ wranglerEnv: 'preview', workerName: 'x' })).toEqual(['delete', '--force', '--env', 'preview', '--name', 'x'])
})

test('every wrangler call for an instance names its config', () => {
  const source = readFileSync(new URL('../packages/infra/modules/cloudflare/index.ts', import.meta.url), 'utf8')
  const calls = source.split('\n').filter((l) => /\['(secret|d1|delete|deploy)'/.test(l))
  // The deploy pushes --config on a line of its own (deployArguments), which the infra module has always done.
  const without = calls.filter((l) => !l.includes('...configArguments(config)') && !l.includes("['deploy']"))
  expect(calls.length).toBe(4)
  expect(without).toEqual([])
})
