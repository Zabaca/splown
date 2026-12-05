import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const config = JSON.parse(read('../wrangler.jsonc').replace(/^\s*\/\/.*$/gm, ''))

test('the Worker is one hostname, on a custom domain, with no second door', () => {
  expect(config.workers_dev).toBe(false)
  expect(config.preview_urls).toBe(false)
  expect(config.routes).toEqual([{ pattern: 'feed.zabaca.com', custom_domain: true }])
})

test('the database is named only, so zbc creates and migrates it; nothing else is bound', () => {
  expect(config.d1_databases).toEqual([{ binding: 'DB', database_name: 'feed-records', migrations_dir: 'migrations' }])
  for (const binding of ['r2_buckets', 'kv_namespaces', 'durable_objects', 'services', 'assets', 'triggers']) {
    expect(config[binding]).toBeUndefined()
  }
})

test('the zbc instance migrates the same database and asks for no secret and no Access', () => {
  const instance = read('../../infra/environments/production/feed.ts')
  expect(instance).toContain("d1Databases: [{ name: 'feed-records' }]")
  expect(instance).not.toContain('workerSecrets')
  expect(instance).not.toMatch(/\baccess:\s*\{/)
})
