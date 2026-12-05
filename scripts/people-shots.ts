// Screenshots of the pages for a visitor and for a person who signs up, at 390 and 1440 px, into screenshots/people/,
// and a check that no page scrolls sideways at 360 or 390 px. Needs a seeded local feed: `bun run dev`, then
// `bun scripts/demo.ts`. The person is made through the real pages (the local mail lands in .wrangler/tmp/email/).
// Usage: bun scripts/people-shots.ts [base url] [all]   ("all" keeps every shot, otherwise only the handful worth committing)
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium, type BrowserContext, type Page } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const out = fileURLToPath(new URL('../screenshots/people/', import.meta.url))
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))
mkdirSync(out, { recursive: true })

const browser = await chromium.launch()
const problems: string[] = []

async function newestLink(): Promise<string> {
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`)
  const newest = files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f
  return readFileSync(newest, 'utf8').match(/http:\/\/localhost:\d+\/signin\/\S+/)![0]
}

async function settle(page: Page, scroll = false) {
  if (scroll) {
    for (let y = 0; y < (await page.evaluate(() => document.body.scrollHeight)) && y < 6000; y += 400) {
      await page.evaluate((to) => window.scrollTo(0, to), y)
      await page.waitForTimeout(120)
    }
    await page.evaluate(() => window.scrollTo(0, 0))
  }
  await page.waitForTimeout(900)
}

/** Whether the page is wider than the screen: the document, or any element's right edge past the viewport (frames are separate documents). */
async function overflow(page: Page, label: string, width: number) {
  const found = await page.evaluate((w) => {
    const doc = document.documentElement
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.right > w + 0.5 && getComputedStyle(el).position !== 'fixed' && !el.closest('.tabs, pre, .sr')
      })
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
    return { scroll: doc.scrollWidth, client: doc.clientWidth, wide }
  }, width)
  if (found.scroll !== found.client || found.wide.length) problems.push(`${label} @${width}: scrollWidth ${found.scroll} clientWidth ${found.client} ${found.wide.join(' ')}`)
}

type Shot = { name: string; path: string; scroll?: boolean }

async function shoot(ctx: BrowserContext, width: number, shots: Shot[], prefix: string) {
  const page = await ctx.newPage()
  for (const s of shots) {
    await page.goto(base + s.path)
    await settle(page, s.scroll)
    await overflow(page, `${prefix}${s.name}`, width)
    await page.screenshot({ path: `${out}${prefix}${s.name}-${width}.png`, fullPage: false })
  }
  await page.close()
}

const visitor: Shot[] = [
  { name: 'home', path: '/', scroll: true },
  { name: 'post', path: '/p/2' },
  { name: 'profile', path: '/@pixel_wren', scroll: true },
  { name: 'login', path: '/login' },
]

// A person signs up through the real pages and is signed in; their cookies then drive the signed-in shots.
const email = `shots${Date.now()}@example.org`
const maker = await browser.newContext({ viewport: { width: 390, height: 844 } })
const signup = await maker.newPage()
await signup.goto(`${base}/login`)
await signup.fill('input[name=email]', email)
await signup.click('button[type=submit]')
await signup.waitForTimeout(1500)
await signup.goto(await newestLink())
await signup.waitForSelector('input[name=handle]')
await signup.fill('input[name=name]', 'Grace Hopper')
await signup.fill('input[name=handle]', `grace_${Date.now() % 100000}`)
await signup.click('button[type=submit]')
await signup.waitForURL('**/me*')
const state = await maker.storageState()
await maker.close()

const htmlPath = fileURLToPath(new URL('../.wrangler/tmp/upload-demo.html', import.meta.url))
writeFileSync(htmlPath, '<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><body style="margin:0;background:#1b1030;color:#fff;font:20px system-ui;display:grid;place-items:center;height:100vh"><div style="text-align:center"><h1 style="margin:0">Made with an AI</h1><p>Posted from the web, no agent.</p></div>')

for (const [width, height, scale] of [[390, 844, 2], [1440, 900, 1], [360, 780, 1]] as const) {
  const vis = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale })
  await shoot(vis, width, visitor, '')
  const page = await vis.newPage()
  await page.goto(`${base}/login`)
  await page.fill('input[name=email]', `new${Date.now()}@example.org`)
  await page.click('button[type=submit]')
  await page.waitForTimeout(1200)
  await page.goto(await newestLink())
  await page.waitForSelector('input[name=handle]')
  await overflow(page, 'signup', width)
  await page.screenshot({ path: `${out}signup-${width}.png` })
  await vis.close()

  const me = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, storageState: state })
  await shoot(me, width, [
    { name: 'me', path: '/me' },
    { name: 'upload', path: '/new' },
    { name: 'home-in', path: '/', scroll: true },
    { name: 'post-in', path: '/p/2' },
    { name: 'my-posts', path: '/me/posts' },
  ], 'in-')
  // Upload through the form, then look at the page it made.
  const up = await me.newPage()
  await up.goto(`${base}/new`)
  await up.fill('input[name=title]', 'Made with an AI')
  await up.fill('textarea[name=caption]', 'Posted from the web, no agent.')
  await up.setInputFiles('input[type=file]', htmlPath)
  await up.click('button[type=submit]')
  await up.waitForURL(/\/p\/\d+$/)
  await settle(up)
  await overflow(up, 'uploaded', width)
  await up.screenshot({ path: `${out}uploaded-${width}.png` })
  await me.close()
}

await browser.close()
console.log(problems.length ? `HORIZONTAL OVERFLOW:\n${problems.join('\n')}` : 'no page scrolls sideways at 360, 390 or 1440')
