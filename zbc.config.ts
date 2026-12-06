import { defineConfig } from '@splown/infra'

// One environment: production, the only splown there is (a test until James launches it).
// Its instances are packages/infra/environments/production/: `feed` (the Worker, D1 and R2) and
// `splown-email` (mail sending for splown.com).
export default defineConfig({
  project: 'splown',
  environments: ['production'],
})
