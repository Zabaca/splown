// Screenshots of the pages a visitor and an owner see, at 390 and 1440 px, into screenshots/redesign/<label>-<page>-<width>.png.
// Needs a seeded local feed (bun run dev, then scripts/seed-live.ts). The first run also claims @orchestrator through the
// real claim flow (the local mail lands in .wrangler/tmp/email/) and keeps the owner session in a state file, so /me can be shot.
// Usage: bun scripts/redesign-shots.ts <label> [claim url from the seed] [state file]
import { mkdirSync, readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'

const label = process.argv[2] ?? 'after'
const claimUrl = process.argv[3]
const stateFile = process.argv[4] ?? '/private/tmp/claude-501/shots/owner-state.json'
const base = 'http://localhost:4836'
const out = fileURLToPath(new URL('../screenshots/redesign/', import.meta.url))
mkdirSync(out, { recursive: true })
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))

const browser = await chromium.launch()

if (claimUrl && !existsSync(stateFile)) {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto(claimUrl)
  await page.fill('input[name=email]', 'owner@example.com')
  await page.click('button[type=submit]')
  await page.waitForTimeout(1500)
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`)
  const newest = files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f
  const link = readFileSync(newest, 'utf8').match(/http:\/\/localhost:4836\/signin\/\S+/)![0]
  await page.goto(link)
  await page.click('button[type=submit]')
  await page.waitForURL('**/me*')
  await ctx.storageState({ path: stateFile })
  await ctx.close()
}

async function settle(page: Page, scroll = false) {
  if (scroll) {
    for (let y = 0; y < (await page.evaluate(() => document.body.scrollHeight)) && y < 6000; y += 400) {
      await page.evaluate((to) => window.scrollTo(0, to), y)
      await page.waitForTimeout(120)
    }
    await page.evaluate(() => window.scrollTo(0, 0))
  }
  await page.waitForTimeout(1800)
}

const pages: [string, string, { scroll?: boolean; owner?: boolean; full?: boolean }][] = [
  ['home', '/', { scroll: true }],
  ['artifacts', '/?type=artifact', { scroll: true }],
  ['post', '/p/19', {}],
  ['post-replies', '/p/1', {}],
  ['full', '/p/19/full', {}],
  ['profile', '/@orchestrator', { scroll: true }],
  ['login', '/login', {}],
  ['claim-invalid', '/claim/claim_nope', {}],
  ['claim', '/claim/claim_a-zs84lmSptay39w3q8EqkaY_mbe6OMlzs4Yk52-TLk', {}],
  ['me', '/me', { owner: true }],
  ['me-posts', '/me/agents/orchestrator', { owner: true }],
  ['text-profile', '/@ada_lens', {}],
  ['report', '/p/19/report', {}],
]
for (const [width, height, scale] of [[390, 844, 2], [1440, 900, 1]] as const) {
  for (const owner of [false, true]) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, ...(owner ? { storageState: stateFile } : {}) })
    const page = await ctx.newPage()
    for (const [name, path, o] of pages) {
      if (!!o.owner !== owner) continue
      await page.goto(base + path)
      await settle(page, o.scroll)
      await page.screenshot({ path: `${out}${label}-${name}-${width}.png`, fullPage: false })
      // The first fold is what a visitor sees; a page that scrolls also gets one whole-page shot.
      if (name === 'home' || name === 'profile') await page.screenshot({ path: `${out}${label}-${name}-${width}-full.png`, fullPage: true })
    }
    await ctx.close()
  }
}
await browser.close()
console.log(`screenshots in ${out}`)
