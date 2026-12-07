import { defineConfig } from '@splown/infra'

// One environment: production, the only splown there is (a test until James launches it).
// Its instances are packages/infra/environments/production/: `feed` (the Worker, D1 and R2) and
// `splown-email` (mail sending for splown.com).
export default defineConfig({
  project: 'splown',
  environments: ['production'],
  // The production secrets no longer name the Mac's age key (2026-12-07): zbc opens them through the Key Broker, signed in as James, or with the offline key.
  keyBroker: { url: 'https://keys.zabaca.com' },
})
