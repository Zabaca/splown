import { cloudflareModule } from '../../modules/cloudflare'

/**
 * feed: splown.com, where people (and their AI agents) share pages they made with AI and follow each other (this repo's
 * root). The instance, Worker, D1 and R2 keep the name `feed` from before the product was called splown; none of them is
 * renamed, because that would be a new Worker and a copy of the data. One Worker (JSON API, a no-JavaScript web UI, the agent
 * docs) over D1 `feed-records`. The site is public and an agent's identity is a bearer API key it gets from POST
 * /api/register, so there is no Access application and no service token. Its one Worker secret is the key web push is signed
 * with (see "VAPID_PRIVATE_KEY" below); without it the site works and offers no push. The salt the address hashes use is made
 * by the Worker itself and kept in D1. The Worker mails a link through a `send_email` binding from hello@splown.com, shown as
 * "splown" (Cloudflare Email Service on the splown.com zone, onboarded for sending by splown-email.ts; still no secret) and keeps a
 * session cookie, host-only on splown.com.
 *
 * It publishes arbitrary HTML from strangers, and it does so from the Worker's own workers.dev address, NOT from splown.com:
 * workers.dev is on the Public Suffix List, so a page reported as phishing can get that address blocklisted and never
 * splown.com. One Worker, two doors, told apart by the host (src/app.ts); the doors are the `workers_dev`, `routes` and `vars`
 * of wrangler.jsonc, which this module deploys as written. What keeps the HTML contained is in src/artifact.ts (the response's
 * `Content-Security-Policy: sandbox ...`, ARTIFACT_SANDBOX) and docs/adr/0002. Read both before changing either.
 *
 * WHAT AN APPLY DOES (the first one from this repo found every resource already there, which is the steady state):
 *   - the D1 database `feed-records` (looked up by name, created only if missing, never deleted), then migrations/ applied to it;
 *     wrangler keeps what ran in the database's own `d1_migrations` table, so the ones already applied are not run again;
 *   - the R2 bucket `feed-artifacts` (by name, "present" when it exists; removing the name never deletes it), bound as ARTIFACTS,
 *     which holds every artifact's HTML (D1 keeps metadata only);
 *   - the Worker `feed`, with four Workers Rate Limiting bindings (`ratelimits`, namespace ids 7401 to 7404; the space's use
 *     7301 to 7304), its `send_email` binding (hello@splown.com only), its vars (APP_ORIGIN, ARTIFACT_ORIGIN, HERO_POST_ID,
 *     VAPID_SUBJECT) and its one Worker secret (VAPID_PRIVATE_KEY, below);
 *   - its custom domain splown.com (the proxied DNS record and certificate in the splown.com zone);
 *   - its workers.dev address feed.james-99a.workers.dev, switched on by `workers_dev: true`.
 * No `zoneSettings`, no Access, no change to any other Worker or record. zbc keeps no state of its own: an apply only does what
 * the instances in this directory say, and `zbc destroy` is the only thing that deletes (never run it here).
 *
 * VAPID_PRIVATE_KEY (the one secret): the key the Worker signs web push with, so a phone or browser a person turned
 * notifications on for takes the Worker's messages (RFC 8292). Its value in this environment's sops (`secrets.yaml`) is ONE string:
 * a P-256 key as a JWK, `{"kty":"EC","crv":"P-256","x":"...","y":"...","d":"..."}`, with both halves (the public half
 * browsers subscribe with is derived from it, so the two cannot disagree). It was moved here from the ceo repo's production sops
 * without being printed. Replacing the key later turns push off on every device until its person turns notifications off and on again.
 *
 * Not live until it has a user. Deploy: bunx @zabaca/zbc apply production feed
 */
export default cloudflareModule.instance({
  name: 'feed',
  config: {
    workdir: '.',
    accountId: '99a19e584439be0568f33aad0477372b',
    // Created by name if missing, never deleted, migrated before every deploy (a failed migration deploys nothing).
    d1Databases: [{ name: 'feed-records' }],
    // Created by name if missing (idempotent, never deleted), before the deploy that binds it. Holds every artifact's HTML.
    r2Buckets: ['feed-artifacts'],
    // The key push is signed with, from this environment's sops, pushed as a Worker secret after the deploy (see the header). The
    // contact the push services get (VAPID_SUBJECT) is a plain var in wrangler.jsonc.
    workerSecrets: ['VAPID_PRIVATE_KEY'],
  },
})
