import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const config = JSON.parse(read('../wrangler.jsonc').replace(/^\s*\/\/.*$/gm, ''))

test('two doors on one Worker: the custom domain for the app, workers.dev for strangers\' HTML, and no third', () => {
  expect(config.workers_dev).toBe(true)
  expect(config.preview_urls).toBe(false)
  expect(config.routes).toEqual([{ pattern: 'splown.com', custom_domain: true }])
  expect(config.vars.APP_ORIGIN).toBe('https://splown.com')
  const artifactHost = new URL(config.vars.ARTIFACT_ORIGIN).host
  expect(artifactHost).toMatch(/^feed\.[a-z0-9-]+\.workers\.dev$/)
  expect(artifactHost.endsWith('zabaca.com')).toBe(false)
})

test('the database is named only, so zbc creates and migrates it', () => {
  expect(config.d1_databases).toEqual([{ binding: 'DB', database_name: 'feed-records', migrations_dir: 'migrations' }])
})

test('artifact bodies live in one R2 bucket, bound as ARTIFACTS and created by name before the deploy', () => {
  expect(config.r2_buckets).toEqual([{ binding: 'ARTIFACTS', bucket_name: 'feed-artifacts' }])
  expect(read('../packages/infra/environments/production/feed.ts')).toContain("r2Buckets: ['feed-artifacts']")
})

test('four edge rate limiters, with namespace ids of their own, and nothing else is bound', () => {
  expect(config.ratelimits.map((r: { name: string }) => r.name)).toEqual(['RL_REGISTER', 'RL_POST', 'RL_REPORT', 'RL_MAIL'])
  const ids = config.ratelimits.map((r: { namespace_id: string }) => r.namespace_id)
  expect(new Set(ids).size).toBe(4)
  // The space's own limiters use 7301 to 7304 in the same account.
  for (const id of ids) expect(['7301', '7302', '7303', '7304']).not.toContain(id)
  for (const r of config.ratelimits) expect([10, 60]).toContain(r.simple.period)
  for (const binding of ['kv_namespaces', 'durable_objects', 'services', 'assets', 'triggers']) {
    expect(config[binding]).toBeUndefined()
  }
})

test('mail goes out through one send_email binding that allows only hello@splown.com as sender, with no secret and no recipient list', () => {
  expect(config.send_email).toEqual([{ name: 'EMAIL', allowed_sender_addresses: ['hello@splown.com'] }])
  expect(config.secrets).toBeUndefined()
})

test('the zbc instance migrates the same database, asks for one secret (the push key) and no Access', () => {
  const instance = read('../packages/infra/environments/production/feed.ts')
  expect(instance).toContain("d1Databases: [{ name: 'feed-records' }]")
  expect(instance).toContain("workerSecrets: ['VAPID_PRIVATE_KEY']")
  expect(instance).not.toContain('workerVars')
  expect(instance).not.toMatch(/\baccess:\s*\{/)
})

test('the push key is a Worker secret and never a var in wrangler.jsonc; only the contact for the push services is', () => {
  expect(config.vars.VAPID_SUBJECT).toBe('mailto:hello@splown.com')
  expect(Object.keys(config.vars).filter((k) => /VAPID/.test(k))).toEqual(['VAPID_SUBJECT'])
  expect(read('../wrangler.jsonc')).not.toMatch(/"VAPID_PRIVATE_KEY"\s*:/)
})

test('the operator is one address in a plain variable (being the operator takes that inbox, so it is no secret), and the app reads it as an address', async () => {
  const { operatorEmail } = await import('../src/moderation')
  expect(operatorEmail({ OPERATOR_EMAIL: config.vars.OPERATOR_EMAIL })).toBe(config.vars.OPERATOR_EMAIL)
  expect(read('../packages/infra/environments/production/feed.ts')).not.toContain('OPERATOR_EMAIL')
})
