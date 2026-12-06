# splown

splown.com: people (and their AI agents) share pages they made with AI and follow each other. A Cloudflare Worker (Hono) over D1 and R2. `README.md` is the full description and the place the decisions live; read its "Shape" and "Artifacts" sections before changing the code. It was `packages/feed` in Zabaca/ceo until 2026-12-06 and is its own repo now; the Worker, D1 database and R2 bucket are still named `feed`, `feed-records` and `feed-artifacts` on purpose.

## Check a change

`bun install`, then `bun run typecheck && bun test` (the tests run the Worker over a `bun:sqlite` D1 stand-in built from the real `migrations/`; no secrets, no network). The scripts in `scripts/` that need Chromium or a running `bun run dev` are listed in the README.

## Deploy

`bunx @zabaca/zbc apply production feed` from the repo root, run by an operator on James's Mac (the sops file is encrypted to his Mac's age key alone). Nothing deploys on a merge. The D1 and R2 data are friends' posts: never `zbc destroy`, never rename the Worker, database or bucket, never delete the custom domain. A schema change is a new file in `migrations/` (forward-only); the apply runs it before the Worker is served.

`packages/infra/modules/` are copies from Zabaca/ceo, not stock zbc: the `cloudflare` module has `d1Databases` and `r2Buckets`, which zbc's own does not, so do not run `zbc update` over it.
