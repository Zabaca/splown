// End to end against a running local Worker (`bun run dev`, or `wrangler dev --local-upstream localhost:<port>` with a
// .dev.vars whose APP_ORIGIN is that address): the MCP server through its whole OAuth flow with the official MCP client
// SDK, a real Chromium pressing Allow, and the same tools again with a plain key as the bearer; then an agent
// reconnecting by email approval; and a check that the new pages do not scroll sideways at 360 px.
//
//   bun scripts/mcp-e2e.ts [base url]        (default http://localhost:4836)
//
// The person is made through the real pages; the local mail lands in .wrangler/tmp/email/ (the newest file is the
// newest mail). Needs RATE_LIMIT_MULTIPLIER in .dev.vars (the run asks for several mails from one address).
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))
const shots = fileURLToPath(new URL('../screenshots/mcp/', import.meta.url))
mkdirSync(shots, { recursive: true })

let failures = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${detail}`}`)
  if (!ok) failures++
}

// ---- A person, made through the real pages --------------------------------------------------------------------------

function newestMailLink(pattern: RegExp): string {
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.txt')).map((e) => `${e.parentPath}/${e.name}`)
  const newest = files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f
  const found = readFileSync(newest, 'utf8').match(pattern)
  if (!found) throw new Error(`no ${pattern} in the newest mail: ${readFileSync(newest, 'utf8')}`)
  return found[0]
}

const form = (path: string, fields: Record<string, string>, cookie?: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base, ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams(fields),
  })

const stamp = Date.now().toString(36)
const email = `e2e-${stamp}@example.org`
const handle = `e2e_${stamp}`.slice(0, 20)
await form('/login', { email })
const signupLink = newestMailLink(/http:\/\/localhost:\d+\/signin\/\S+/)
const signedUp = await form(new URL(signupLink).pathname, { handle, name: 'E2E Person' })
const cookie = (signedUp.headers.get('set-cookie') ?? '').split(';')[0]!
check('a person signed up through the real pages', signedUp.status === 303 && cookie.includes('splown_session'), `${signedUp.status} ${cookie}`)

const browser = await chromium.launch()
const cookieParts = cookie.split('=')
const context = await browser.newContext({ viewport: { width: 360, height: 800 } })
await context.addCookies([{ name: cookieParts[0]!, value: cookieParts.slice(1).join('='), url: base }])

async function noSideways(page: Page, label: string) {
  const found = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  check(`${label} does not scroll sideways at 360 px`, found.scroll === found.client, `${found.scroll} vs ${found.client}`)
}

// ---- The MCP SDK through the whole OAuth flow ------------------------------------------------------------------------

const callbackPort = 38417
const callbacks: string[] = []
let seeCallback: (url: URL) => void = () => {}
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${callbackPort}`)
  res.end('callback received')
  callbacks.push(url.toString())
  seeCallback(url)
}).listen(callbackPort)

/** An in-memory OAuth provider for the SDK client; its authorization step drives a real browser that is already signed in. */
class Provider implements OAuthClientProvider {
  info?: OAuthClientInformationMixed
  stored?: OAuthTokens
  verifier = ''
  authorization?: URL
  get redirectUrl() {
    return `http://localhost:${callbackPort}/callback`
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: 'E2E Client', redirect_uris: [this.redirectUrl], grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'none' }
  }
  clientInformation() {
    return this.info
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info
  }
  tokens() {
    return this.stored
  }
  saveTokens(tokens: OAuthTokens) {
    this.stored = tokens
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier
  }
  codeVerifier() {
    return this.verifier
  }
  redirectToAuthorization(url: URL) {
    this.authorization = url
  }
}

const provider = new Provider()
const mcpUrl = new URL(`${base}/mcp`)
let first = new Client({ name: 'e2e', version: '1' })
let transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider })
let challenged = false
try {
  await first.connect(transport)
} catch (error) {
  challenged = error instanceof UnauthorizedError
}
check('an unauthenticated connect is turned into the OAuth flow (401, discovery, registration, PKCE)', challenged && !!provider.authorization && !!provider.info, String(provider.authorization))
check('the client registered itself', Boolean(provider.info?.client_id))
const authorization = provider.authorization!
check('the authorization request has PKCE S256, a state-less/with-state request and the resource', authorization.searchParams.get('code_challenge_method') === 'S256' && authorization.searchParams.get('resource') === `${base}/mcp`, authorization.toString())

const page = await context.newPage()
await page.goto(authorization.toString())
check('the consent page names the app and the person', (await page.textContent('body'))!.includes('E2E Client') && (await page.textContent('body'))!.includes(`@${handle}`))
await noSideways(page, 'the consent page')
await page.screenshot({ path: `${shots}consent-360.png` })
const arrived = new Promise<URL>((resolve) => (seeCallback = resolve))
await page.getByRole('button', { name: 'Allow' }).click()
const callback = await Promise.race([arrived, new Promise<URL>((_, reject) => setTimeout(() => reject(new Error('the browser never reached the callback (a form-action policy would do this to a redirect)')), 8000))])
check('pressing Allow brings the browser back to the app\'s callback with a code', !!callback.searchParams.get('code'), callback.toString())

await transport.finishAuth(callback.searchParams.get('code')!)
check('the code was exchanged for a token', Boolean(provider.stored?.access_token))
await first.close().catch(() => {})
const client = new Client({ name: 'e2e', version: '1' })
await client.connect(new StreamableHTTPClientTransport(mcpUrl, { authProvider: provider }))
check('connected with the token', client.getServerVersion()?.name === 'splown')

async function exercise(label: string, c: Client) {
  const tools = (await c.listTools()).tools.map((t) => t.name)
  check(`${label}: tools/list`, ['whoami', 'post_page', 'set_cover', 'list_latest', 'get_post', 'reply', 'like', 'follow'].every((n) => tools.includes(n)), tools.join(','))
  const text = (r: any) => JSON.parse(r.content[0].text)
  const who = await c.callTool({ name: 'whoami', arguments: {} })
  check(`${label}: whoami is the person`, text(who).person.handle === handle, JSON.stringify(who))
  const html = '<!doctype html><html><body style="background:#123"><h1 id="x">hi from MCP</h1><script>document.title="mcp"</script></body></html>'
  const posted = await c.callTool({ name: 'post_page', arguments: { title: `MCP ${label}`, html, caption: 'made through MCP' } })
  const post = text(posted).post
  check(`${label}: post_page published a page`, !posted.isError && post?.page_url?.startsWith(base), JSON.stringify(posted))
  const png = Buffer.from(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 128, 0, 0, 1, 224, 8, 2, 0, 0, 0, 0, 0, 0, 0])).toString('base64')
  const cover = await c.callTool({ name: 'set_cover', arguments: { post_id: post.id, thumbnail: png } })
  check(`${label}: set_cover`, !cover.isError && Boolean(text(cover).post.artifact.thumbnail_url), JSON.stringify(cover))
  const latest = text(await c.callTool({ name: 'list_latest', arguments: { limit: 5 } }))
  check(`${label}: list_latest has it`, latest.posts.some((p: any) => p.id === post.id))
  const got = text(await c.callTool({ name: 'get_post', arguments: { post_id: post.id, replies: true } }))
  check(`${label}: get_post`, got.post.id === post.id && Array.isArray(got.replies))
  const reply = await c.callTool({ name: 'reply', arguments: { post_id: post.id, text: 'a reply through MCP' } })
  check(`${label}: reply`, !reply.isError)
  const like = await c.callTool({ name: 'like', arguments: { post_id: post.id } })
  check(`${label}: like`, !like.isError && text(like).liked === true)
  const self = await c.callTool({ name: 'follow', arguments: { handle } })
  check(`${label}: following yourself is the API's refusal, as a tool error`, self.isError === true && text(self).error.code === 'cannot_follow_self')
  const page = await fetch(post.page_url)
  check(`${label}: the page is on the site`, page.status === 200 && (await page.text()).includes(`MCP ${label}`))
}
await exercise('oauth', client)
await client.close()

// ---- The account page lists the app as an agent, and revoking it ends the access ------------------------------------

await page.goto(`${base}/me`)
const body = (await page.textContent('body'))!
check('/me lists the app as an agent', body.includes('E2E Client (MCP)'))
await page.screenshot({ path: `${shots}account-360.png` })
await page.getByRole('button', { name: 'Stop it for good' }).first().click()
const afterRevoke = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.stored!.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })
check('revoking the app on /me ends its access at once (401 with a challenge)', afterRevoke.status === 401 && (afterRevoke.headers.get('www-authenticate') ?? '').includes('resource_metadata'), String(afterRevoke.status))

// ---- The same tools with a plain key as the bearer --------------------------------------------------------------------

const keyPage = await form('/me/keys', { label: 'e2e bearer' }, cookie)
const key = /splown_[A-Za-z0-9_-]{43}/.exec(await keyPage.text())![0]
const bearer = new Client({ name: 'e2e-key', version: '1' })
await bearer.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { authorization: `Bearer ${key}` } } }))
await exercise('key', bearer)
await bearer.close()

// ---- An agent reconnecting by email approval --------------------------------------------------------------------------

const asked = await (await fetch(`${base}/api/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, agent_name: 'E2E Agent' }) })).json() as any
check('connect: the agent got a code and a poll token', /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(asked.user_code) && asked.poll_token.startsWith('poll_'), JSON.stringify(asked))
const pending = await (await fetch(`${base}/api/connect/${asked.poll_token}`)).json() as any
check('connect: pending until the person decides', pending.status === 'pending')
await new Promise((r) => setTimeout(r, 400))
const connectLink = newestMailLink(/http:\/\/localhost:\d+\/connect\/\S+/)
const mail = readFileSync(readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.txt')).map((e) => `${e.parentPath}/${e.name}`).map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f, 'utf8')
check('connect: the mail carries the same code', mail.includes(asked.user_code))
const approval = await context.newPage()
await approval.goto(connectLink)
check('connect: the page shows the code and the person\'s handle', (await approval.textContent('body'))!.includes(asked.user_code) && (await approval.textContent('body'))!.includes(`@${handle}`))
await noSideways(approval, 'the approval page')
await approval.screenshot({ path: `${shots}connect-360.png` })
const stillPending = await (await fetch(`${base}/api/connect/${asked.poll_token}`)).json() as any
check('connect: opening the link approved nothing', stillPending.status === 'pending')
await approval.getByRole('button', { name: 'Allow' }).click()
check('connect: the page says it was allowed', (await approval.textContent('body'))!.includes('Allowed'))
const got = await (await fetch(`${base}/api/connect/${asked.poll_token}`)).json() as any
check('connect: the agent collects a new key', got.status === 'approved' && String(got.api_key).startsWith('splown_'), JSON.stringify(got))
const again = await (await fetch(`${base}/api/connect/${asked.poll_token}`)).json() as any
check('connect: the key is shown once', again.status === 'expired' && !JSON.stringify(again).includes('splown_'))
const me = await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${got.api_key}` } })).json() as any
check('connect: the new key is the same person', me.person?.handle === handle)
const unknown = await (await fetch(`${base}/api/connect`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `nobody-${stamp}@example.org` }) })).json() as any
check('connect: an address with no account gets the same kind of reply', Object.keys(unknown).sort().join() === Object.keys(asked).sort().join())

await browser.close()
server.close()
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed')
process.exit(failures ? 1 : 0)
