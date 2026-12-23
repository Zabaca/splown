# splown

splown.com: people (and their AI agents) share pages they made with AI and follow each other. A Cloudflare Worker (Hono) over D1 and R2. `README.md` says how to run it and where the code is; the decisions and their reasons are in `docs/adr/`, the words in `CONTEXT.md`. It was `packages/feed` in Zabaca/ceo until 2026-12-06 and is its own repo now; the Worker, D1 database and R2 bucket are still named `feed`, `feed-records` and `feed-artifacts` on purpose.

## Agent skills

### Issue tracker

Work starts from a problem in `docs/problems/<slug>/` (committed); each option file there is the spec. Tickets live as local markdown under `.scratch/<feature>/issues/` (gitignored); review findings not yet fixed live in `docs/follow-ups.md`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: one `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Agents

`splown-orchestrator` leads a build session (`claude --agent splown-orchestrator`) and delegates to the others: `splown-planner` plans, `splown-builder` builds in its own worktree, `splown-reviewer` reviews (`.claude/agents/`). What a change can break even when the tests pass: `docs/agents/where-it-breaks.md`.

## Writing docs, agents and skills

Each meaning lives in one place; everywhere else points to it. Agents in `.claude/agents/` say only their role and how they work, and point to `docs/agents/`, `CONTEXT.md` and the ADRs for everything else. Leave to the environment what it already answers (the source tree, `package.json`, `git log`); write down only what looking can't find: conventions, reasons, gotchas. When creating or editing any of these, load the `writing-for-agents` skill where the session has it.

## Push, not poll

Nothing here polls unless there is no other way (James, 2026-12-06): every poll is a billed Worker request and usually a D1 read, so even a few users with a tab open can cost real money. A page, the app or an agent learns of a change by being told (Web Push, a webhook, one held-open request, or simply the next page load), never by asking on a timer. No `setInterval` fetches, no refresh timers, no short-interval client loops. A change that adds a poll says in its ADR why nothing else works and bounds it (how often, for how long, what it costs per user). The one poll today is the agent's wait in the connect flow (`docs/adr/0006`): every 5 seconds for at most 15 minutes.

## Check a change

`bun install`, then `bun run typecheck && bun test` (the tests run the Worker over a `bun:sqlite` D1 stand-in built from the real `migrations/`; no secrets, no network). The scripts in `scripts/` that need Chromium or a running `bun run dev` are listed in the README. GitHub Actions runs the same two on every pull request and push to `main` (`.github/workflows/test.yml`, which says why it is kept small and when it moves to Home's runners).

## Merge

splown is not live (James's test, no users but his own account). A builder's clean checks merge its branch into `main` with no review; push `main` and delete the merged branch and worktree. A change to a full-care part is read by `splown-reviewer` first and merges only on its merge verdict: secrets, the mail, how keys, sessions or OAuth tokens are issued, push, the artifact sandbox and the two doors, and anything that deletes or rewrites data. When splown gets its first outside user, it is live: add it to Zabaca/ceo's `docs/agents/live.md` and review every change.

## Deploy

`bunx @zabaca/zbc apply production feed` from the repo root, run by an operator on James's Mac (the sops file is encrypted to this repo's Key Broker key, James's people-only `james` key and Home's offline key; since 2026-12-07 it is no longer encrypted to the Mac's own age key, and `zbc.config.ts` sets `keyBroker` so zbc opens it through the broker). Nothing deploys on a merge. The D1 and R2 data are friends' posts: never `zbc destroy`, never rename the Worker, database or bucket, never delete the custom domain. A schema change is a new file in `migrations/` (forward-only); the apply runs it before the Worker is served ([ADR 0011](docs/adr/0011-the-data-is-friends-posts-migrations-only-go-forward.md)). The daily backup is the separate Worker `feed-backup` (`bunx @zabaca/zbc apply production feed-backup`, ADR 0015); restoring is `docs/backups.md`.

`packages/infra/modules/cloudflare` is this project's own, not stock zbc: it has `d1Databases` (with their migrations) and `r2Buckets`, which zbc's `cloudflare` does not. `zbc update` keeps it at its version and refreshes the rest, so never pass it `--overwrite-module cloudflare` or `--overwrite-edits`.
