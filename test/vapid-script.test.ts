// scripts/make-vapid-key.ts: the private key goes to stdout only, as the value sops takes; the public half and the
// instructions go to stderr; what it makes is a key the Worker accepts.
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { parseVapidKey } from '../src/webpush'

const script = fileURLToPath(new URL('../scripts/make-vapid-key.ts', import.meta.url))
const run = (...args: string[]) => Bun.spawnSync(['bun', script, ...args], { stdout: 'pipe', stderr: 'pipe' })

test('stdout is the private key as a JSON string for sops, and nothing else; stderr has the public half and never the private one', () => {
  const out = run()
  expect(out.exitCode).toBe(0)
  const stdout = out.stdout.toString()
  const stderr = out.stderr.toString()
  // One line: a JSON string whose content is the JWK.
  const value = JSON.parse(stdout.trim())
  expect(typeof value).toBe('string')
  const jwk = JSON.parse(value)
  expect(Object.keys(jwk).sort()).toEqual(['crv', 'd', 'kty', 'x', 'y'])
  const key = parseVapidKey(value)
  expect(key).not.toBeNull()
  expect(stderr).toContain(key!.publicKey)
  expect(stderr).not.toContain(jwk.d)
  expect(stdout.trim().split('\n')).toHaveLength(1)
})

test('--raw prints the bare JWK; another argument is refused', () => {
  const raw = run('--raw')
  expect(parseVapidKey(raw.stdout.toString().trim())).not.toBeNull()
  const bad = run('--nope')
  expect(bad.exitCode).toBe(2)
  expect(bad.stdout.toString()).toBe('')
})

test('two runs make two different keys', () => {
  expect(run().stdout.toString()).not.toBe(run().stdout.toString())
})
