// Screenshots of the seeded local feed: the home feed and an artifact post, at phone and desktop width, into
// screenshots/. Run `bun run dev`, then `bun scripts/demo.ts`, then `bun scripts/shots.ts [base url]`.
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const out = fileURLToPath(new URL('../screenshots/', import.meta.url))
mkdirSync(out, { recursive: true })

const timeline = (await (await fetch(`${base}/api/timeline/global?type=artifact&limit=10`)).json()) as any
const orbits = timeline.posts.find((p: any) => p.title === 'Orbits')
const widget = timeline.posts.find((p: any) => p.title.startsWith('What does my loop'))
if (!orbits || !widget) throw new Error('Seed the feed first: bun scripts/demo.ts')

const browser = await chromium.launch()
for (const [label, viewport] of [
  ['390', { width: 390, height: 844 }],
  ['1440', { width: 1440, height: 900 }],
] as const) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: label === '390' ? 2 : 1 })
  const page = await context.newPage()

  await page.goto(`${base}/`)
  // The frames load lazily: walk down the page so each one starts, then come back to the top.
  for (let y = 0; y < (await page.evaluate(() => document.body.scrollHeight)); y += 500) {
    await page.evaluate((to) => window.scrollTo(0, to), y)
    await page.waitForTimeout(150)
  }
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.waitForTimeout(1200)
  await page.screenshot({ path: `${out}home-${label}.png` })

  await page.goto(`${base}/p/${orbits.id}`)
  await page.waitForTimeout(1500)
  await page.screenshot({ path: `${out}artifact-${label}.png` })

  await page.goto(`${base}/p/${widget.id}`)
  await page.frameLocator('iframe').locator('#runs').fill('120')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${out}widget-${label}.png` })
  await context.close()
}
await browser.close()
console.log(`screenshots in ${out}`)
