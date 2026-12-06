#!/usr/bin/env bun
// Makes the key splown signs web push with (VAPID, RFC 8292): a fresh P-256 key as the JWK the Worker secret
// `VAPID_PRIVATE_KEY` holds (src/webpush.ts reads it, and derives the public half a browser needs from it).
//
//   bun scripts/make-vapid-key.ts | sops set --value-stdin packages/infra/environments/production/secrets.yaml '["VAPID_PRIVATE_KEY"]'
//
// STDOUT is the PRIVATE key and nothing else, as the JSON string sops takes (the JWK is stored as one string value, the way
// packages/kid-net stores its key), so it can be piped straight into sops and never shown. STDERR says what was made and
// prints the PUBLIC half (safe to share; it is what browsers subscribe with) and the next steps. Nothing is written to a
// file, and nothing here deploys: the secret reaches the Worker on the next `bunx @zabaca/zbc apply production feed`.
//
//   --raw   print the bare JWK object instead of the sops value (for a test, or another secret store)
//
// Replacing the key later turns push off on every device until each person turns notifications off and on again, so
// make it once.
import { generateVapidKey, parseVapidKey } from '../src/webpush'

const raw = process.argv.includes('--raw')
const unknown = process.argv.slice(2).filter((a) => a !== '--raw')
if (unknown.length > 0) {
  console.error('Usage: bun scripts/make-vapid-key.ts [--raw]')
  process.exit(2)
}

const jwk = await generateVapidKey()
const key = parseVapidKey(jwk)
if (!key) {
  console.error('The key made was not a whole P-256 key. Nothing was printed.')
  process.exit(1)
}
process.stdout.write(`${raw ? jwk : JSON.stringify(jwk)}\n`)
console.error(`Made a VAPID key. Public half (safe to share): ${key.publicKey}`)
console.error('The private key went to stdout only. If you did not pipe it into sops, it is gone: run this again.')
console.error('Next: it is the Worker secret VAPID_PRIVATE_KEY (packages/infra/environments/production/secrets.yaml), then: bunx @zabaca/zbc apply production feed')
