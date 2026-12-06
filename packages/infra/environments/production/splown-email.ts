import { cloudflareEmailModule } from '../../modules/cloudflare-email'

/**
 * Cloudflare Email Service for splown.com: outbound sending only (SPF, DKIM, DMARC and the bounce MX), so the `feed` Worker
 * (the splown site, this repo's root) can send its sign-in and claim mail from an address on its own domain. Nothing receives
 * mail here: no routing, no catch-all, no mailbox.
 *
 * First applied 2026-12-06 from the ceo repo; the feed Worker has sent as "splown" from hello@splown.com since then. Applying it
 * again is idempotent (list, then create only what is missing); it deletes nothing.
 *
 * The zone is looked up by name, which needs Zone Read on the deploy token; if the token lacks it, replace `zone` with
 * `zoneId: '<the splown.com zone id>'` (the zone's Overview page, or GET /zones?name=splown.com). Sending needs the Workers
 * Paid plan, which the account has.
 */
export default cloudflareEmailModule.instance({
  name: 'splown-email',
  config: {
    accountId: '99a19e584439be0568f33aad0477372b',
    zone: 'splown.com',
    domain: 'splown.com',
    enableSending: true,
    enableRouting: false,
  },
})
