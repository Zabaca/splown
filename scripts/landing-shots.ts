// The splash and the feed in real Chromium: what a first-time visitor, a returning one (with and without script) and a
// signed-in person see, at 360, 390, 1280, 1440 and 1920 px, with a check that no page scrolls sideways and that the splash
// fits the window at 360 px when it can. Needs a seeded local splown: `bun run dev`, `bun scripts/demo.ts`.
// Usage: bun scripts/landing-shots.ts [base url] [output dir]   (default output dir: .wrangler/tmp/landing/, not committed)
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const out = (process.argv[3] ?? fileURLToPath(new URL('../.wrangler/tmp/landing/', import.meta.url))).replace(/\/?$/, '/')
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))
mkdirSync(out, { recursive: true })

const problems: string[] = []
const notes: string[] = []
const SIZES = [
  [360, 780],
  [390, 844],
  [1280, 800],
  [1440, 900],
  [1920, 1080],
] as const

async function overflow(page: Page, label: string, width: number) {
  const found = await page.evaluate((w) => {
    const doc = document.documentElement
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.right > w + 0.5 && getComputedStyle(el).position !== 'fixed' && !el.closest('.sr, pre')
      })
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
    return { scroll: doc.scrollWidth, client: doc.clientWidth, wide }
  }, width)
  if (found.scroll !== found.client || found.wide.length) problems.push(`${label} @${width}: scrollWidth ${found.scroll} clientWidth ${found.client} ${found.wide.join(' ')}`)
}

async function settle(page: Page) {
  for (let y = 0; y < (await page.evaluate(() => document.body.scrollHeight)) && y < 5000; y += 400) {
    await page.evaluate((to) => window.scrollTo(0, to), y)
    await page.waitForTimeout(100)
  }
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(1200)
}

const columns = (page: Page) =>
  page.evaluate(() => {
    const tops = [...document.querySelectorAll('.vcard')].map((c) => Math.round(c.getBoundingClientRect().top + scrollY))
    return tops.filter((t) => t === tops[0]).length
  })

const browser = await chromium.launch()

for (const [width, height] of SIZES) {
  // A first-time visitor: the splash, then the way past it with script (in place).
  const first = await browser.newContext({ viewport: { width, height } })
  const page = await first.newPage()
  await page.goto(`${base}/`)
  await page.waitForTimeout(1500)
  await overflow(page, 'splash', width)
  const box = await page.evaluate(() => ({ h: document.querySelector('.splash')!.getBoundingClientRect().height, header: !!document.querySelector('header.top') }))
  notes.push(`splash @${width}x${height}: ${Math.round(box.h)} px tall (${box.h <= height + 1 ? 'fits' : 'scrolls'}), header ${box.header}`)
  if (width === 360 && box.h > height + 1) problems.push(`splash does not fit 360x${height}: ${Math.round(box.h)}`)
  await page.screenshot({ path: `${out}splash-${width}.png` })
  await page.click('button.dark')
  await page.waitForSelector('.vgrid')
  const url = page.url()
  await settle(page)
  await overflow(page, 'feed', width)
  notes.push(`feed @${width}: ${await columns(page)} columns, url ${url.replace(base, '')}, cookie ${(await first.cookies()).map((c) => c.name).join(',')}`)
  await page.screenshot({ path: `${out}feed-${width}.png` })
  // Reload: the splash stays gone.
  await page.reload()
  notes.push(`reload @${width}: splash ${await page.locator('.splash').count()}`)
  await page.goto(`${base}/@pixel_wren`)
  await settle(page)
  await overflow(page, 'profile', width)
  await page.screenshot({ path: `${out}profile-${width}.png` })
  await page.goto(`${base}/p/2`)
  await page.waitForTimeout(800)
  await overflow(page, 'post', width)
  await page.screenshot({ path: `${out}post-${width}.png` })
  await page.goto(`${base}/about`)
  await overflow(page, 'about', width)
  await first.close()
}

// No script: the close button and the big button are plain form posts.
for (const label of ['dark', 'close']) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, javaScriptEnabled: false })
  const page = await ctx.newPage()
  await page.goto(`${base}/`)
  await page.click(`button.${label}`)
  await page.waitForSelector('.vgrid')
  notes.push(`no script, ${label}: lands on ${page.url().replace(base, '')} with the grid, splash ${await page.locator('.splash').count()}`)
  await ctx.close()
}

// A signed-in person: never the splash, the rail on a wide screen.
const mail = () => {
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`)
  const newest = files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f
  return readFileSync(newest, 'utf8').match(/http:\/\/localhost:\d+\/signin\/\S+/)![0]
}
const maker = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const signup = await maker.newPage()
await signup.goto(`${base}/login`)
await signup.fill('input[name=email]', `shots${Date.now()}@example.org`)
await signup.click('button[type=submit]')
await signup.waitForTimeout(1500)
await signup.goto(mail())
await signup.waitForSelector('input[name=handle]')
await signup.fill('input[name=name]', 'Grace Hopper')
await signup.fill('input[name=handle]', `grace_${Date.now() % 100000}`)
await signup.click('button[type=submit]')
await signup.waitForURL('**/me*')
const state = await maker.storageState()
await maker.close()
for (const [width, height] of [[1440, 900], [1280, 800], [390, 844]] as const) {
  const ctx = await browser.newContext({ viewport: { width, height }, storageState: state })
  const page = await ctx.newPage()
  await page.goto(`${base}/`)
  await settle(page)
  notes.push(`signed in @${width}: splash ${await page.locator('.splash').count()}, rail visible ${await page.locator('.rail').isVisible()}, welcomed cookie ${(await ctx.cookies()).some((c) => c.name === 'splown_welcomed')}`)
  await overflow(page, 'signed-in feed', width)
  await page.screenshot({ path: `${out}in-feed-${width}.png` })
  await page.goto(`${base}/following`)
  await settle(page)
  await overflow(page, 'following', width)
  await ctx.close()
}

await browser.close()
console.log(notes.join('\n'))
console.log(problems.length ? `PROBLEMS:\n${problems.join('\n')}` : 'no page scrolls sideways at 360, 390, 1280, 1440 or 1920 px, and the splash fits at 360')
console.log(`shots in ${out}`)
