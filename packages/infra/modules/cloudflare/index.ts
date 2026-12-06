import * as path from 'node:path'
import * as fs from 'node:fs'
import { execSync, spawnSync } from 'node:child_process'
import { z } from 'zod'
import { defineModule } from '../../src/define-module'

/**
 * cloudflare — deploys a Cloudflare Worker (optionally with static assets, a
 * Durable Object, and a Container) via `wrangler deploy`.
 *
 * This is a THIN orchestrator, the same shape as the turso module: `apply` runs
 * on the operator machine, reads CF creds from `ctx.secrets`, runs an optional
 * local build, then shells `wrangler deploy` in the package's own directory. The
 * Worker TOPOLOGY (name, assets binding, durable_objects, containers,
 * migrations) lives in that package's `wrangler.jsonc` — wrangler is the source
 * of truth for it, not this module. That keeps the module reusable for both
 * plain assets Workers (e.g. a static Astro/Next site) and container-backed
 * payloads (e.g. a DO-bound NATS server).
 *
 * Auth is non-interactive: wrangler reads `CLOUDFLARE_API_TOKEN` +
 * `CLOUDFLARE_ACCOUNT_ID` from the environment, so no `wrangler login` is
 * needed. Worker secrets (e.g. CLAUDE_CODE_OAUTH_TOKEN) are pushed via
 * `wrangler secret put`, piped through stdin so no secret value is ever
 * interpolated into a command string.
 *
 * NOTE on containers (Phase B): `wrangler deploy` builds the container image
 * with Docker, so Docker must be running locally at apply time, and the account
 * must be on a Workers Paid plan with Containers enabled. A plain assets Worker
 * (Phase A) has neither requirement.
 *
 * Two config knobs shape WHICH worker a given apply targets:
 *   - `wranglerEnv` selects a named `env.<name>` block in the package's
 *     wrangler.jsonc (`--env`), so one package can ship distinct workers per zbc
 *     environment from a single config file.
 *   - `workerName` renames the deployed worker (`--name`), which is what powers
 *     per-PR preview workers (`zbc-<app>-pr-<N>`). The `*.workers.dev` deploy-URL
 *     regex still matches a renamed worker's URL.
 *
 * IMPORT SYNC: only what an entry names. `workerSecrets` and `workerVars` entries
 * are a plain name (resolved from this environment's secrets.yaml), a
 * `{ name, secret }` (the Worker binding `name`, taken from the secrets.yaml key
 * `secret`, for when the Worker's own name is another instance's key there), a
 * `{ name, value }` literal, or a `{ name, from, output }` reference into an
 * imported instance's outputs (`ctx.imports[from][output]`). Secrets are pushed
 * via `wrangler secret put`, piped through stdin; vars are passed as `wrangler
 * deploy --var KEY:VALUE`. The two fields are deliberately separate: a var is
 * visible in the dashboard, a secret is not, so an imported value's exposure is an
 * explicit per-entry choice, never inferred. A reference to an instance not listed
 * in `imports`, or to an output it doesn't emit, is a hard error naming both.
 * Imports that nothing references push nothing: an Access instance's outputs
 * include a service token's secret, which must never reach a Worker by default.
 * (Until 2026-11-01 every output of every import was pushed as a secret named
 * `<INSTANCE>_<OUTPUT>`; no instance here used it.)
 */

/** Resolve the wrangler binary: prefer the package-local one, else `bunx`. */
function resolveWrangler(workdir: string): { cmd: string; pre: string[] } {
  const local = path.join(workdir, 'node_modules', '.bin', 'wrangler')
  if (fs.existsSync(local)) return { cmd: local, pre: [] }
  // Fall back to bunx on the NODE runtime. Never pass --bun: wrangler under
  // the bun runtime exits 0 after uploading the version but silently skips the
  // deploy/trigger step (2026-07-12 lov incident in Zabaca/ceo: three green
  // applies, zero code deployed).
  return { cmd: 'bunx', pre: ['wrangler'] }
}

/**
 * Whether wrangler's output says a deploy happened. A Worker with a route or a workers.dev address prints "Deployed <name> triggers".
 * A Worker with no address at all (the knowledge app, which only bindings reach) prints "No targets deployed for <name>" instead,
 * though it uploaded and activated a version. That form counts only beside both "Uploaded <name>" and "Current Version ID:", the two
 * lines the --bun incident's silent skip never printed, so the guard against an exit 0 that deployed nothing still holds.
 */
export function deployConfirmed(out: string): boolean {
  if (/Deployed\s+\S+\s+triggers/.test(out)) return true
  return (
    /No targets deployed for\s+\S+/.test(out) && /^\s*Uploaded\s+\S+/m.test(out) && /Current Version ID:\s*\S+/.test(out)
  )
}

/** Run wrangler in `workdir` with CF creds in the env; return captured stdout. */
function wrangler(workdir: string, args: string[], env: NodeJS.ProcessEnv, input?: string): string {
  const { cmd, pre } = resolveWrangler(workdir)
  // spawnSync (not execFileSync) so BOTH streams are captured on success too:
  // wrangler splits its human output across stdout/stderr, and parsing only
  // stdout is how the 2026-07-12 silent-no-deploy went unnoticed.
  const res = spawnSync(cmd, [...pre, ...args], {
    cwd: workdir,
    env,
    input,
    maxBuffer: 64 * 1024 * 1024,
  })
  const combined = `${res.stdout?.toString() ?? ''}\n${res.stderr?.toString() ?? ''}`
  if (res.status !== 0 || res.error) {
    throw new Error(
      `wrangler ${args.join(' ')} failed (exit ${res.status}):\n${combined.trim() || res.error?.message}`,
    )
  }
  return combined
}

/**
 * The arguments of `wrangler deploy` for a config. Pure, so a test can pin what a sitting will run: `--config` for a stage of a Durable Object
 * transfer (below), `--env`, `--name`, the container rollout, and each `--var`.
 */
export function deployArguments(
  config: { wranglerEnv?: string; workerName?: string; immediateContainerRollout?: boolean; wranglerConfig?: string },
  accessAud: string | undefined,
  vars: { name: string; value: string }[],
): string[] {
  const args = ['deploy']
  if (config.wranglerConfig) args.push('--config', config.wranglerConfig)
  if (config.wranglerEnv) args.push('--env', config.wranglerEnv)
  if (config.workerName) args.push('--name', config.workerName)
  if (config.immediateContainerRollout) args.push('--containers-rollout', 'immediate')
  // Not a secret: the audience tag rides in every assertion Access issues.
  if (accessAud) args.push('--var', `CF_ACCESS_AUD:${accessAud}`)
  for (const { name, value } of vars) args.push('--var', `${name}:${value}`)
  return args
}

/** One live check of the `classHome` guard: the Worker `worker`'s binding `binding` must point at `expected` (null: at the Worker's own class; else the name of the Worker whose class it is bound to by `script_name`). */
export type ClassHomeCheck = { worker: string; binding: string; expected: string | null }
export type ClassHomeGuard = { checks: ClassHomeCheck[]; hint?: string }

/**
 * Where a Durable Object class lives, for the guard on an apply during a transfer between Workers (option 01 of docs/problems/space-is-a-front-door-before-four-apps; the first move, the knowledge store, is docs/space-installs/zabaca/one-worker-u2.md). `bindings` is the `bindings` array of the Worker's LIVE settings
 * (`GET /accounts/<id>/workers/scripts/<name>/settings`); a class bound with no `script_name` is the Worker's own, and one bound with a `script_name` is that Worker's.
 * `check.expected` is where the file about to be deployed (or the state it relies on) puts it. Returns the reason to refuse, or null to go ahead; a Worker with no such binding live (a first deploy)
 * has nothing to contradict. Pure, so a test can pin it.
 */
export function classHomeRefusal(bindings: unknown, check: ClassHomeCheck, hint?: string): string | null {
  if (!Array.isArray(bindings)) return null
  const live = bindings.find((b) => b && typeof b === 'object' && b.type === 'durable_object_namespace' && b.name === check.binding) as
    | { script_name?: string | null }
    | undefined
  if (!live) return null
  const actual = live.script_name ? live.script_name : null
  if (actual === check.expected) return null
  const where = (home: string | null) => (home === null ? `the ${check.worker} Worker's own` : `the ${home} Worker's`)
  return `${check.worker} binds ${check.binding} to ${where(actual)} class, and this apply expects it at ${where(check.expected)}. A Durable Object class is mid-transfer, and this apply could provision a new, EMPTY class beside the stored one or drop the class's declaration. Nothing was deployed. ${hint ?? 'Deploy the file of the step you mean (the runbook of the move), or finish the move and flip the default file to its end state.'}`
}

/** The live reads behind the `classHome` guard: throws to refuse (or when the settings cannot be read), returns for a go-ahead, and goes ahead for a Worker that does not exist yet (404). `fetchImpl` is for a test. */
export async function assertClassHome(guard: ClassHomeGuard, accountId: string, apiToken: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  for (const check of guard.checks) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${encodeURIComponent(check.worker)}/settings`
    const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${apiToken}` } })
    if (res.status === 404) continue
    const text = await res.text()
    let body: { success?: boolean; result?: { bindings?: unknown } } = {}
    try {
      body = JSON.parse(text)
    } catch {}
    if (!res.ok || !body.success) {
      throw new Error(`Could not read ${check.worker}'s live settings to check where its Durable Object class lives (${res.status}): ${text.slice(0, 200)}. Nothing was deployed.`)
    }
    const refusal = classHomeRefusal(body.result?.bindings, check, guard.hint)
    if (refusal) throw new Error(refusal)
  }
}

const buildSchema = z.object({
  command: z.string(),
  cwd: z.string().optional(),
})

/**
 * A worker secret/var entry: a plain name (resolved from this environment's
 * secrets.yaml), a `{ name, secret }` (Worker binding `name` from the
 * secrets.yaml key `secret`), a `{ name, value }` literal (config that is not a
 * secret) or a `{ name, from, output }` reference into an imported instance's
 * outputs (`ctx.imports[from][output]`).
 */
const workerValueSchema = z.union([
  z.string(),
  z.object({
    /** Env var name inside the Worker. */
    name: z.string(),
    /** The key in this environment's secrets.yaml that holds the value. */
    secret: z.string(),
  }),
  z.object({
    name: z.string(),
    /** Literal value, straight from this instance's config file. */
    value: z.string(),
  }),
  z.object({
    name: z.string(),
    /** Instance name, which must be listed in this instance's `imports`. */
    from: z.string(),
    /** Which output of that instance to read. */
    output: z.string(),
  }),
])

type WorkerValueEntry = z.infer<typeof workerValueSchema>

/** Resolve a workerSecrets/workerVars entry to its `{ name, value }` pair. */
export function resolveWorkerValue(
  entry: WorkerValueEntry,
  ctx: { secrets: Record<string, string>; imports: Record<string, unknown> },
  fieldName: string,
): { name: string; value: string } {
  const fromSecrets = (key: string, name: string) => {
    const value = ctx.secrets[key]
    if (!value) {
      throw new Error(`${fieldName} references "${key}" but it's missing from this environment's secrets.yaml`)
    }
    return { name, value }
  }
  if (typeof entry === 'string') return fromSecrets(entry, entry)
  if ('secret' in entry) return fromSecrets(entry.secret, entry.name)
  if ('value' in entry) return { name: entry.name, value: entry.value }

  const instanceOutputs = ctx.imports[entry.from]
  if (instanceOutputs === undefined) {
    throw new Error(
      `${fieldName} entry "${entry.name}" references instance "${entry.from}", which is not in this instance's imports`,
    )
  }
  const value = (instanceOutputs as Record<string, unknown> | null)?.[entry.output]
  if (typeof value !== 'string') {
    throw new Error(
      `${fieldName} entry "${entry.name}" references output "${entry.output}" on instance "${entry.from}", which doesn't emit it`,
    )
  }
  // An output that came back empty is never deployed: an empty Access audience is read by a Worker as "refuse everyone", and an empty token id admits nobody. The instance that emits it only warns, so the
  // refusal is here, before anything is built or pushed.
  if (value === '') {
    throw new Error(
      `${fieldName} entry "${entry.name}" references output "${entry.output}" on instance "${entry.from}", which came back empty: refusing to deploy a Worker with it`,
    )
  }
  return { name: entry.name, value }
}

/**
 * `access` hands the Worker its application's audience tag as the var
 * CF_ACCESS_AUD, so a `workerVars` entry of that name would put two `--var
 * CF_ACCESS_AUD` on one deploy and leave the Worker with whichever wrangler
 * kept. Refused before anything is called. Pure; exported for tests.
 */
export function assertNoAudClash(config: { access?: unknown; workerVars: WorkerValueEntry[] }): void {
  if (!config.access) return
  const named = config.workerVars.some((entry) => (typeof entry === 'string' ? entry : entry.name) === 'CF_ACCESS_AUD')
  if (named) {
    throw new Error(
      'workerVars names CF_ACCESS_AUD, but `access` already sets it from its own application. Drop one: use `access`, or declare the application in its own instance and reference its `aud`.',
    )
  }
}

export const cloudflareModule = defineModule({
  name: 'cloudflare',
  configSchema: z.object({
    /** Package dir (relative to projectRoot) that holds wrangler.jsonc. */
    workdir: z.string(),
    /**
     * Cloudflare account id. Not a secret (it appears in the dashboard URL), so
     * it lives in config — only the API token is held in secrets.yaml.
     */
    accountId: z.string(),
    /** Optional local build run before deploy (e.g. `vite build` for assets). */
    build: buildSchema.optional(),
    /**
     * Worker secrets to push after deploy. Each entry names a key in this
     * environment's secrets.yaml; the same name becomes a Worker secret
     * binding (read at runtime as `env.<NAME>`). Pushed via `wrangler secret
     * put` with the value piped through stdin. An entry can also be a
     * `{ name, secret }` (binding `name` from the key `secret`), or a
     * `{ name, from, output }` reference into an import's outputs.
     */
    workerSecrets: z.array(workerValueSchema).default([]),
    /**
     * Worker vars passed on the deploy (`--var KEY:VALUE`). Not secret: they are
     * visible in the dashboard. A `{ name, value }` literal, or a
     * `{ name, from, output }` reference into an imported instance's outputs, such
     * as an Access application's audience tag for a Worker that verifies its own
     * assertions.
     */
    workerVars: z.array(workerValueSchema).default([]),
    /**
     * R2 buckets to CREATE before the Worker deploys, by name.
     *
     * The binding itself stays in the worker's own wrangler.jsonc, same as
     * routes and Durable Objects: wrangler owns what the script can see, this
     * owns that the resource exists. A binding to a bucket nobody created fails
     * the deploy with "bucket not found", which is a confusing way to learn
     * that a provisioning step is missing from every file in the repo.
     *
     * Idempotent and FORWARD-ONLY, like zoneSettings and Access. An existing
     * bucket is left exactly as it is, and removing a name from this list does
     * NOT delete the bucket: that would make a config edit destroy stored
     * objects, which no deploy should be able to do by accident.
     */
    r2Buckets: z.array(z.string()).default([]),
    /**
     * D1 databases to CREATE (by name) before the Worker deploys, then migrate.
     *
     * Same split as r2Buckets: the binding lives in the worker's wrangler.jsonc
     * as a NAME-ONLY `d1_databases` entry (`database_name` + `migrations_dir`,
     * no `database_id`), which wrangler resolves by name at deploy, so no id is
     * ever copied into a file. This guarantees the database exists, then runs
     * `wrangler d1 migrations apply <name> --remote` BEFORE the deploy: a bundle
     * that reaches a schema which is not there yet fails in production, while a
     * migration that fails leaves nothing deployed and the previous bundle live.
     *
     * FORWARD-ONLY and never deletes, on purpose. The standalone `d1` module's
     * destroy deletes its database; a database holding records must not be one
     * config edit away from gone. Removing an entry here only stops migrating it.
     */
    d1Databases: z
      .array(z.object({ name: z.string(), migrate: z.boolean().default(true) }))
      .default([]),
    /**
     * For container-backed Workers: roll the running container to the new image
     * IMMEDIATELY on deploy (`--containers-rollout immediate`). The wrangler
     * default is a GRADUAL rollout, which never drains a single always-warm,
     * DO-bound container — so a redeployed image silently never takes effect
     * until the container idle-sleeps. Set true whenever the image matters at
     * deploy time. No-op for asset-only Workers.
     */
    immediateContainerRollout: z.boolean().default(false),
    /**
     * Wrangler named environment (`--env <name>`). When set, deploy and every
     * `secret put` target the matching `env.<name>` block in the package's
     * wrangler.jsonc, so a non-production zbc environment (e.g. `preview`) can
     * ship a DISTINCT worker (own name/domain/bindings) from the same package —
     * without a separate wrangler config. Omit for the top-level (production)
     * worker.
     */
    wranglerEnv: z.string().optional(),
    /**
     * A wrangler config file other than the package's `wrangler.jsonc` (`--config <file>`, relative to `workdir`): ONE STEP of a Durable Object class's transfer between
     * Workers. Cloudflare moves a class in a fixed order of deploys (option 01 of docs/problems/space-is-a-front-door-before-four-apps), and some of them are different files (a Worker on `exports` that expects the class, one that has handed
     * it over; the first move's runbook is docs/space-installs/zabaca/one-worker-u2.md, and its instances picked the file by an environment variable, deleted with its cleanup). The expressive part
     * (`exports`, `expecting-transfer`, `transferred`, `script_name`) is wrangler's own and lives in those files; this only lets an instance pick one. Do NOT use it for a
     * Worker built by Vite (the deploy is of the build's output, which a `--config` would bypass): such an instance picks the file in its build command instead.
     */
    wranglerConfig: z.string().optional(),
    /**
     * A guard for an apply that is not one of its Worker's own steps, while a Durable Object class is mid-transfer between Workers (option 01 of docs/problems/space-is-a-front-door-before-four-apps): before anything is built or
     * deployed, each check's Worker's LIVE binding is read from Cloudflare, and the apply is refused when one contradicts where the file about to be deployed (or the state it relies on) puts the class
     * (`expected`: null for that Worker's own class, or the name of the Worker whose class it is bound to by `script_name`). Why: after the class has moved, the pre-move file would declare it live again
     * and Cloudflare would provision a new, empty store beside the stored one, and another instance's apply (the inbox imports `knowledge`) can trigger that. An instance sets it unless the step
     * it deploys is one of its OWN whose live state contradicts the default file (a Worker's own step is the operator's word; another Worker's is not; the U2 move's instances picked the step by an environment variable, deleted with its cleanup). `hint` is the sentence the refusal ends with. Refuses on a contradiction, goes ahead for a Worker
     * that does not exist yet, and fails if the settings cannot be read. NO INSTANCE USES IT NOW, AND IT STAYS ON PURPOSE: the next move of a class between Workers needs the same guard, and so do `wranglerConfig`, `deployArguments` and packages/infra/src/transfer.ts. (The `knowledge`, `meet`, `inbox` and `space` instances used it for the three moves of option 01 of space-is-a-front-door-before-four-apps.)
     */
    classHome: z
      .object({ checks: z.array(z.object({ worker: z.string(), binding: z.string(), expected: z.string().nullable() })).min(1), hint: z.string().optional() })
      .optional(),
    /**
     * Override the deployed worker name (`--name <workerName>`). This is what
     * enables per-PR preview workers (e.g. `zbc-landing-pr-42`) from a single
     * wrangler.jsonc: the preview instance sets a PR-scoped name so each PR
     * lands on its own isolated worker + `*.workers.dev` URL. Omit to use the
     * `name` declared in wrangler.jsonc.
     */
    workerName: z.string().optional(),
    /**
     * Zone settings to enforce after deploy, keyed by Cloudflare setting id
     * (e.g. `always_use_https`, `automatic_https_rewrites`). Requires
     * `zoneName`. These are ZONE-wide, not per-worker, so declare them on the
     * one instance that owns the domain.
     *
     * Why this exists: `always_use_https` was OFF on roamside.com, so
     * http://roamside.com/app served 200 over an insecure origin and the
     * browser refused Geolocation outright, and 8 of 8 insecure drives failed
     * with zero chapters played. A zone toggle no file described cost real
     * users, which is exactly the drift this module is supposed to prevent.
     *
     * Enforcement is FORWARD-ONLY: removing a key here does not restore the
     * Cloudflare default, and `destroy` leaves these settings alone (tearing
     * down a POC should not turn HTTPS off zone-wide). To revert one, set it
     * explicitly to its old value and apply.
     */
    zoneSettings: z.record(z.string(), z.unknown()).default({}),
    /** Zone (apex domain) that `zoneSettings` applies to, e.g. `roamside.com`. */
    zoneName: z.string().optional(),
    /**
     * Cloudflare Access in front of this Worker's hostname: a self-hosted
     * Access application plus an allow policy over `allowedEmails`. Anyone
     * else never reaches the Worker, and those who do arrive carrying a
     * `cf-access-jwt-assertion` header the Worker can read for identity.
     *
     * Why this exists: recon was deployed on 2026-07-30 with Access left as a
     * manual dashboard step, so for twenty minutes recon.zabaca.com was fully
     * public and reported every anonymous visitor as the operator. "Who may
     * reach this app" is exactly the kind of state that must not live only in
     * a dashboard, for the same reason `zoneSettings` exists: an operator
     * cannot review, diff, or reproduce a setting no file describes, and the
     * failure is silent because a deployed app looks identical either way.
     *
     * Idempotent: the application is matched on `domain` and updated in place,
     * and its policy is matched by name, so re-applying does not accumulate
     * duplicates.
     *
     * Applied BEFORE `wrangler deploy` (since 2026-10-09), so a new hostname is
     * never served ahead of its gate, and the application's audience tag is
     * deployed as the var `CF_ACCESS_AUD`. A Worker that verifies the
     * assertion itself (packages/tax) checks it against that tag; every other
     * Worker simply ignores the extra var.
     *
     * Enforcement is FORWARD-ONLY, like zoneSettings. `destroy` deliberately
     * leaves the Access application alone: tearing down a Worker must never be
     * a path that quietly removes an auth policy.
     *
     * Requires the API token to carry `Access: Apps and Policies Write` in
     * addition to its Workers scopes.
     */
    /**
     * The account's Zero Trust organization: its display name, and the
     * `auth_domain` that is the hostname of the login page every protected app
     * redirects to.
     *
     * ACCOUNT-WIDE, not per-app. Declare it on the one instance that owns
     * Access, the same way `zoneSettings` is declared on the instance that owns
     * the domain, or two instances will fight over it on every apply.
     *
     * Why this is in a file rather than left in the dashboard: Cloudflare
     * generates a random team name when Zero Trust is activated (ours came up
     * `falling-snow-60b6`) and it is editable, so leaving it alone means the
     * public login hostname is a value nobody chose, nobody can reproduce, and
     * no file describes. That is the same drift `zoneSettings` exists to stop.
     *
     * PUT is idempotent, so re-applying is a no-op when it already matches.
     */
    accessOrganization: z
      .object({
        /** Display name, e.g. `Zabaca`. */
        name: z.string(),
        /** Login hostname, e.g. `zabaca.cloudflareaccess.com`. Globally unique across Cloudflare. */
        authDomain: z.string(),
      })
      .optional(),
    access: z
      .object({
        /**
         * Hostname to protect, e.g. `recon.zabaca.com`. It may carry a path
         * (`meet.zabaca.com/start`), and then only that path and everything under
         * it is behind Access while the rest of the host stays public: the
         * application is made on exactly this string, the way `bypassPaths` makes
         * its applications. An instance that does this must have its Worker verify
         * the assertion itself, since the rest of the host carries none.
         */
        domain: z.string(),
        /** Addresses allowed in. At least one, because an empty allow list reads as "allow nobody" but is far more likely a config slip. */
        allowedEmails: z.array(z.string()).min(1),
        /** How long a session lasts before re-authenticating, Cloudflare's duration format. */
        sessionDuration: z.string().default('24h'),
        /**
         * Paths that skip the Access login, e.g. `/api/runs`. Each becomes its
         * own Access application at `<domain><path>` with a bypass policy, and
         * a more specific application wins over the parent.
         *
         * For machine callers that cannot hold a browser session. The Worker
         * MUST authenticate these paths itself: bypass means Access steps
         * aside, not that the path is safe. recon's `/api/runs` carries a
         * `Bearer $RUNNER_TOKEN` check that is closed when the secret is unset.
         *
         * A Cloudflare service token is the tighter answer and keeps the path
         * off the public internet entirely. See `serviceTokens` below, which
         * admits one but deliberately does not mint one.
         */
        bypassPaths: z.array(z.string()).default([]),
        /**
         * Names of EXISTING Access service tokens admitted to this app, so a
         * script or an agent can reach it without a browser session.
         *
         * The module ADMITS tokens, it does not MINT them: a token's secret is
         * shown once at creation and a declarative module cannot store that
         * without writing back into sops. Mint by hand, put the id and secret
         * in `secrets.yaml`, then name it here. An unknown name is a hard error
         * rather than a silently empty policy.
         *
         * Each name becomes an include on ONE policy with
         * `decision: 'non_identity'`, and that decision is the whole point. A
         * service token carries no identity, so adding it to the `allow` policy
         * above does nothing at all: the request still redirects to the login,
         * with no error to explain why. This cost a debug cycle on 2026-08-02
         * and is the reason machine access gets its own policy.
         *
         * Separate is also how it is revoked. Setting this to `[]` (or removing
         * the line) DELETES the policy on the next apply and cannot disturb the
         * human policy, which is a different object.
         *
         * That deletion is a deliberate exception to this module's otherwise
         * forward-only posture. `destroy` still leaves Access alone, because
         * tearing down a Worker must never quietly remove an auth policy. But
         * an EXPLICIT empty declaration is not a teardown, it is someone saying
         * "no machine may reach this", and a file that says so while production
         * keeps admitting a token is the exact drift this module exists to
         * stop. It also removes an asymmetry that would surprise anyone:
         * dropping an address from `allowedEmails` takes effect immediately,
         * because that policy's include is rewritten whole on every apply.
         */
        serviceTokens: z.array(z.string()).default([]),
      })
      .optional(),
  }),
  outputs: z.object({
    deployUrl: z.string(),
  }),
  async apply(config, ctx) {
    const apiToken = ctx.secrets['CLOUDFLARE_API_TOKEN']
    if (!apiToken) throw new Error('Missing secret: CLOUDFLARE_API_TOKEN')

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: apiToken,
      CLOUDFLARE_ACCOUNT_ID: config.accountId,
    }

    const workdir = path.resolve(ctx.projectRoot, config.workdir)

    assertNoAudClash(config)

    // 0. The guard for a plain apply mid-transfer (see `classHome`): read the live binding and refuse BEFORE anything is built or deployed.
    if (config.classHome) await assertClassHome(config.classHome, config.accountId, apiToken)

    // 1. Optional local build (assets). Inherit stdio so build output streams.
    if (config.build) {
      const buildCwd = path.resolve(ctx.projectRoot, config.build.cwd ?? config.workdir)
      console.log(
        `  Building: ${config.build.command} (in ${path.relative(ctx.projectRoot, buildCwd) || '.'})`,
      )
      execSync(config.build.command, { cwd: buildCwd, stdio: 'inherit', env })
    }

    // Shared by the D1, Access and zone-settings steps below.
    const cf = async (path: string, init?: RequestInit) => {
      const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
      })
      // Parse defensively: a CF edge error can be an HTML page, and a bare
      // "Unexpected token '<'" would say nothing about which call failed.
      const text = await res.text()
      let body: { success: boolean; result?: any; errors?: unknown }
      try {
        body = JSON.parse(text)
      } catch {
        throw new Error(`Cloudflare API ${path} returned ${res.status}, non-JSON: ${text.slice(0, 200)}`)
      }
      if (!body.success) {
        throw new Error(`Cloudflare API ${path} failed (${res.status}): ${JSON.stringify(body.errors)}`)
      }
      return body.result
    }

    // 1b. Create R2 buckets BEFORE the deploy, because a wrangler.jsonc binding
    //     to a bucket that does not exist fails the deploy outright.
    for (const bucket of config.r2Buckets) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${config.accountId}/r2/buckets`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: bucket }),
      })
      const body = (await res.json()) as { success: boolean; errors?: { code?: number; message?: string }[] }
      // 10004 is "bucket already exists", which is the steady state on every
      // apply after the first and must not read as a failure.
      if (body.success) console.log(`  R2 bucket created: ${bucket}`)
      else if (body.errors?.some((e) => e.code === 10004)) console.log(`  R2 bucket present: ${bucket}`)
      else throw new Error(`R2 bucket ${bucket} failed: ${JSON.stringify(body.errors)}`)
    }

    // 1c. D1: create if missing, then migrate, all before the deploy. The API
    //     takes a database NAME where the docs say id (verified 2026-10-09: 200
    //     for a name that exists, 404 code 7404 for one that does not). The
    //     list endpoint's `?name=` is a substring filter, so it is not used.
    for (const { name, migrate } of config.d1Databases) {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${encodeURIComponent(name)}`,
        { headers: { Authorization: `Bearer ${apiToken}` } },
      )
      if (res.status === 404) {
        await cf(`/accounts/${config.accountId}/d1/database`, { method: 'POST', body: JSON.stringify({ name }) })
        console.log(`  D1 database created: ${name}`)
      } else if (res.ok) {
        console.log(`  D1 database present: ${name}`)
      } else {
        throw new Error(`D1 database ${name} lookup failed (${res.status}): ${(await res.text()).slice(0, 200)}`)
      }
      if (!migrate) continue
      const said = wrangler(workdir, ['d1', 'migrations', 'apply', name, '--remote'], env)
      const summary = said
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /No migrations to apply|✅|Migrations to be applied|\.sql/.test(line))
        .join('; ')
      console.log(`  Migrated D1 ${name}: ${summary || 'done'}`)
    }

    // 1d. Access BEFORE the deploy, so no hostname this config declares is ever
    //     served without its gate, including on the very first apply. The
    //     application's audience tag is handed to the Worker as a var below, so
    //     a Worker that verifies Access assertions checks them against ITS OWN
    //     application rather than any app in the organisation.
    let accessAud: string | undefined

    // Name the Zero Trust organization. Before the app step, because this is
    // the login hostname every protected app redirects to.
    if (config.accessOrganization) {
      const { name, authDomain } = config.accessOrganization
      const org = await cf(`/accounts/${config.accountId}/access/organizations`, {
        method: 'PUT',
        body: JSON.stringify({ name, auth_domain: authDomain }),
      })
      console.log(`  Zero Trust org: ${org?.name} at ${org?.auth_domain}`)
    }

    // Put Cloudflare Access in front of the Worker. Matched on domain and
    // policy name so re-applying updates in place rather than piling up
    // duplicate applications, which would be indistinguishable in the
    // dashboard and would each need revoking separately.
    if (config.access) {
      const { domain, allowedEmails, sessionDuration, bypassPaths, serviceTokens } = config.access
      const base = `/accounts/${config.accountId}/access`
      const apps = (await cf(`${base}/apps`)) as { id: string; domain: string }[] | null
      const existing = apps?.find((a) => a.domain === domain)
      const appBody = JSON.stringify({
        name: domain,
        domain,
        type: 'self_hosted',
        session_duration: sessionDuration,
      })
      const app = existing
        ? await cf(`${base}/apps/${existing.id}`, { method: 'PUT', body: appBody })
        : await cf(`${base}/apps`, { method: 'POST', body: appBody })
      console.log(`  Access application ${existing ? 'updated' : 'created'}: ${domain}`)
      accessAud = app.aud
      if (!accessAud) throw new Error(`Access application ${domain} returned no audience tag`)

      // Bypass applications first, so a machine path is never briefly behind a
      // login it cannot satisfy. A more specific application wins in Access.
      for (const rawPath of bypassPaths) {
        const bypassDomain = `${domain}${rawPath.startsWith('/') ? rawPath : `/${rawPath}`}`
        const priorApp = apps?.find((a) => a.domain === bypassDomain)
        const body = JSON.stringify({ name: bypassDomain, domain: bypassDomain, type: 'self_hosted', session_duration: sessionDuration })
        const bypassApp = priorApp
          ? await cf(`${base}/apps/${priorApp.id}`, { method: 'PUT', body })
          : await cf(`${base}/apps`, { method: 'POST', body })
        const priorPolicies = (await cf(`${base}/apps/${bypassApp.id}/policies`)) as { id: string; name: string }[] | null
        const NAME = `${bypassDomain} machine bypass`
        const prior = priorPolicies?.find((p) => p.name === NAME)
        await cf(`${base}/apps/${bypassApp.id}/policies${prior ? `/${prior.id}` : ''}`, {
          method: prior ? 'PUT' : 'POST',
          body: JSON.stringify({ name: NAME, decision: 'bypass', include: [{ everyone: {} }] }),
        })
        console.log(`  Access bypass ${prior ? 'updated' : 'created'}: ${bypassDomain} (Worker must authenticate this path itself)`)
      }

      // One app-scoped policy, named after the app so the match is stable even
      // if the allow list changes. App-scoped rather than reusable: this policy
      // exists to protect this one app, and a reusable policy silently shared
      // across apps is how an unrelated deploy widens access to this one.
      const POLICY_NAME = `${domain} allowed operators`
      const policies = (await cf(`${base}/apps/${app.id}/policies`)) as { id: string; name: string }[] | null
      const priorPolicy = policies?.find((p) => p.name === POLICY_NAME)
      const policyBody = JSON.stringify({
        name: POLICY_NAME,
        decision: 'allow',
        include: allowedEmails.map((email) => ({ email: { email } })),
      })
      await cf(`${base}/apps/${app.id}/policies${priorPolicy ? `/${priorPolicy.id}` : ''}`, {
        method: priorPolicy ? 'PUT' : 'POST',
        body: policyBody,
      })
      console.log(`  Access policy ${priorPolicy ? 'updated' : 'created'}: ${allowedEmails.join(', ')}`)

      // Machine callers, in their own policy because `non_identity` cannot
      // share one with `allow`. Named after the app for the same reason the
      // operators policy is: the match must survive the list changing.
      const TOKEN_POLICY_NAME = `${domain} service tokens`
      const priorTokenPolicy = policies?.find((p) => p.name === TOKEN_POLICY_NAME)
      if (serviceTokens.length) {
        const minted = (await cf(`${base}/service_tokens`)) as { id: string; name: string }[] | null
        const admitted = serviceTokens.map((name) => {
          const token = minted?.find((t) => t.name === name)
          // Loud, because the quiet failure is a policy that includes nothing
          // and therefore admits nobody, which looks identical to a typo in the
          // caller's credentials.
          if (!token) throw new Error(`Access service token not found: ${name}. Names match exactly; mint it in Zero Trust first.`)
          return token
        })
        await cf(`${base}/apps/${app.id}/policies${priorTokenPolicy ? `/${priorTokenPolicy.id}` : ''}`, {
          method: priorTokenPolicy ? 'PUT' : 'POST',
          body: JSON.stringify({
            name: TOKEN_POLICY_NAME,
            decision: 'non_identity',
            include: admitted.map((t) => ({ service_token: { token_id: t.id } })),
          }),
        })
        console.log(`  Access service tokens ${priorTokenPolicy ? 'updated' : 'created'}: ${admitted.map((t) => t.name).join(', ')}`)
      } else if (priorTokenPolicy) {
        await cf(`${base}/apps/${app.id}/policies/${priorTokenPolicy.id}`, { method: 'DELETE' })
        console.log(`  Access service tokens REVOKED: ${TOKEN_POLICY_NAME} deleted, no machine may reach ${domain}`)
      }
    }

    // 2. Resolve every workerVars/workerSecrets entry BEFORE the deploy, so a bad
    //    reference (an unknown import, a missing output or secret) fails with
    //    nothing deployed. Pure; only the wrangler calls below have effects.
    const resolvedVars = config.workerVars.map((entry) => resolveWorkerValue(entry, ctx, 'workerVars'))
    const resolvedSecrets = config.workerSecrets.map((entry) => resolveWorkerValue(entry, ctx, 'workerSecrets'))

    // 2b. Deploy. Creates/updates the Worker script (+ assets, DO, container).
    //    --env selects the named wrangler environment (e.g. preview) so it ships
    //    a distinct worker from the same package; --name overrides the worker
    //    name (per-PR preview workers); both omitted = the package's default.
    const deployArgs = deployArguments(config, accessAud, resolvedVars)
    console.log(
      `  Deploying via wrangler (in ${config.workdir})${config.wranglerConfig ? ` [config: ${config.wranglerConfig}]` : ''}${config.wranglerEnv ? ` [env: ${config.wranglerEnv}]` : ''}${config.workerName ? ` [name: ${config.workerName}]` : ''}${config.immediateContainerRollout ? ' [immediate container rollout]' : ''}${resolvedVars.length ? ` [vars: ${resolvedVars.map((v) => v.name).join(', ')}]` : ''}`,
    )
    const out = wrangler(workdir, deployArgs, env)
    // Success theater guard: wrangler can exit 0 without actually deploying
    // (the --bun incident above). Require the deploy confirmation.
    if (!deployConfirmed(out)) {
      throw new Error(
        `wrangler deploy exited 0 but printed neither "Deployed ... triggers" nor, for a Worker with no address, "No targets deployed for ..." with its "Uploaded" and "Current Version ID" lines:\n${out}`,
      )
    }
    const urlMatch = out.match(/https:\/\/[^\s"',]+\.workers\.dev[^\s"',]*/)
    const deployUrl = urlMatch?.[0] ?? ''
    console.log(`  Deployed: ${deployUrl || '(URL not parsed, see wrangler output)'}`)

    // 3. Push Worker secrets (after deploy: the script must exist first). Value
    //    piped via stdin so it never lands in a command string or the log.
    for (const { name, value } of resolvedSecrets) {
      // Secret targeting: wrangler's `secret put --env <e>` ALWAYS derives the
      // legacy `<name>-<e>` script (ignoring --name AND an env-level `name` in
      // wrangler.jsonc; observed 2026-07-16, GCAL secrets landing on a phantom
      // foothill-metabolic-production while the deploy served foothill-metabolic).
      // So when workerName pins the script, target secrets by --name ALONE.
      const secretArgs = ['secret', 'put', name]
      if (config.workerName) secretArgs.push('--name', config.workerName)
      else if (config.wranglerEnv) secretArgs.push('--env', config.wranglerEnv)
      wrangler(workdir, secretArgs, env, value)
      console.log(`  Set Worker secret: ${name}`)
    }

    // 4. Enforce zone settings. Zone-wide, so only the instance that owns the
    //    domain should declare them. PATCH is idempotent; Cloudflare returns
    //    the applied value, which we log so an apply shows what it changed.
    const settings = Object.entries(config.zoneSettings)
    if (settings.length > 0) {
      if (!config.zoneName) throw new Error('zoneSettings requires zoneName')
      const zones = await cf(`/zones?name=${encodeURIComponent(config.zoneName)}`)
      const zoneId = zones?.[0]?.id
      if (!zoneId) throw new Error(`Cloudflare zone not found: ${config.zoneName}`)
      for (const [id, value] of settings) {
        const applied = await cf(`/zones/${zoneId}/settings/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ value }),
        })
        console.log(`  Zone setting ${config.zoneName} ${id} = ${JSON.stringify(applied?.value)}`)
      }
    }

    return { deployUrl }
  },
  async destroy(config, ctx) {
    const apiToken = ctx.secrets['CLOUDFLARE_API_TOKEN']
    if (!apiToken) throw new Error('Missing secret: CLOUDFLARE_API_TOKEN')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: apiToken,
      CLOUDFLARE_ACCOUNT_ID: config.accountId,
    }
    const workdir = path.resolve(ctx.projectRoot, config.workdir)
    // `wrangler delete` removes the Worker (and its DO/container). Non-fatal if
    // already gone. --env / --name target the same worker `apply` deployed
    // (named environment and/or per-PR preview name).
    try {
      const deleteArgs = ['delete', '--force']
      if (config.wranglerEnv) deleteArgs.push('--env', config.wranglerEnv)
      if (config.workerName) deleteArgs.push('--name', config.workerName)
      wrangler(workdir, deleteArgs, env)
      console.log('  Deleted Worker')
    } catch (err) {
      console.log(`  Worker delete skipped: ${(err as Error).message}`)
    }
  },
})
