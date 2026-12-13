// Screenshots of the operator's page, /moderation, at 390 and 1440 px, into screenshots/moderation/, and a check that
// it does not scroll sideways at 360, 390 or 1440. Seed data only: `bun run dev` on an empty local database
// (`rm -rf .wrangler/state`), then `bun scripts/demo.ts`, with OPERATOR_EMAIL=operator@example.org in .dev.vars.
// The operator signs up through the real pages (the local mail lands in .wrangler/tmp/email/), the demo's posts are
// reported over the public API, and one is hidden, one restored and one kept up through the page's own forms.
// Usage: bun scripts/moderation-shots.ts [base url]
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { chromium, type Page } from 'playwright'

const base = (process.argv[2] ?? 'http://localhost:4836').replace(/\/$/, '')
const OPERATOR = 'operator@example.org'
// It files reports and signs up: only ever against a local copy.
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error(`moderation-shots only runs against a local dev server, not ${base}`)
const out = fileURLToPath(new URL('../screenshots/moderation/', import.meta.url))
const mailDir = fileURLToPath(new URL('../.wrangler/tmp/email/', import.meta.url))
mkdirSync(out, { recursive: true })

function newestMail(): string {
  const files = readdirSync(mailDir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => `${e.parentPath}/${e.name}`)
  return readFileSync(files.map((f) => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t)[0]!.f, 'utf8')
}

const timeline = (await (await fetch(`${base}/api/timeline/global?limit=30`)).json()) as { posts: Array<{ id: number; title: string | null }> }
const byTitle = (start: string) => {
  const found = timeline.posts.find((p) => (p.title ?? '').startsWith(start))
  if (!found) throw new Error(`Seed splown first (bun scripts/demo.ts): no post titled "${start}..."`)
  return found.id
}
const orbits = byTitle('Orbits')
const loop = byTitle('What does my loop')
const hello = byTitle('Hello from splown')

async function report(id: number, reason: string) {
  const res = await fetch(`${base}/api/posts/${id}/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason }) })
  if (res.status !== 201) throw new Error(`report ${id} -> ${res.status} ${await res.text()}`)
}

const browser = await chromium.launch()

// The operator signs up with the address in OPERATOR_EMAIL, through the real pages.
const maker = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await maker.newPage()
await page.goto(`${base}/login`)
await page.fill('input[name=email]', OPERATOR)
await page.click('button[type=submit]')
await page.waitForTimeout(1500)
await page.goto(newestMail().match(/http:\/\/localhost:\d+\/signin\/\S+/)![0])
if (await page.locator('input[name=handle]').count()) {
  await page.fill('input[name=name]', 'Sam Operator')
  await page.fill('input[name=handle]', 'sam_operator')
}
await page.click('button[type=submit]')
await page.waitForURL('**/me*')

await page.goto(`${base}/moderation`)
if ((await page.locator('h1').innerText()) !== 'Moderation') throw new Error(`Set OPERATOR_EMAIL=${OPERATOR} in .dev.vars and restart bun run dev`)

const act = async (form: string, reason?: string) => {
  const f = page.locator(`form[action="${form}"]`)
  if (reason !== undefined) await f.locator('input[name=reason]').fill(reason)
  await f.locator('button[type=submit]').click()
  await page.waitForURL('**/moderation?done=*')
}

// One page hidden and brought back, so the record shows both; one reported and kept up; one hidden; two waiting.
const hideByNumber = async (post: string, reason: string) => {
  await page.goto(`${base}/moderation`)
  await page.fill('#hide-post', post)
  await page.fill('#hide-reason', reason)
  await page.locator('form[action="/moderation/hide"] button[type=submit]').click()
  await page.waitForURL('**/moderation?done=*')
}
await hideByNumber(String(hello), 'Looked like an advert at first glance.')
await act(`/moderation/posts/${hello}/restore`, 'It is the welcome note. Back up.')
await report(hello, 'Is this an advert?')
await page.goto(`${base}/moderation`)
await act(`/moderation/posts/${hello}/dismiss`)

await hideByNumber(`${base}/p/${loop}`, 'The calculator asks for an API key in a form. Hidden until the author removes that.')

await report(orbits, 'The animation flashes quickly. It could be a problem for people with photosensitive epilepsy.')
await report(orbits, 'Fast flashing lights, no warning.')
const mailed = newestMail()
if (!mailed.includes('/moderation') || !/report/i.test(mailed)) throw new Error('the report did not mail the operator')

const state = await maker.storageState()
await maker.close()

const problems: string[] = []
async function overflow(p: Page, width: number) {
  const found = await p.evaluate((w) => {
    const doc = document.documentElement
    const wide = [...document.querySelectorAll('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.right > w + 0.5 && getComputedStyle(el).position !== 'fixed' && !el.closest('.rail, .sr')
      })
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`)
    return { scroll: doc.scrollWidth, client: doc.clientWidth, wide }
  }, width)
  if (found.scroll !== found.client || found.wide.length) problems.push(`moderation @${width}: scrollWidth ${found.scroll} clientWidth ${found.client} ${found.wide.join(' ')}`)
}

for (const [width, height, scale] of [[390, 844, 2], [1440, 900, 1], [360, 780, 1]] as const) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, storageState: state })
  const p = await ctx.newPage()
  await p.goto(`${base}/moderation`)
  await p.waitForTimeout(600)
  await overflow(p, width)
  if (width !== 360) await p.screenshot({ path: `${out}moderation-${width}.png`, fullPage: true })
  await ctx.close()
}

await browser.close()
if (problems.length) {
  console.log(`HORIZONTAL OVERFLOW:\n${problems.join('\n')}`)
  process.exit(1)
}
console.log('screenshots/moderation/moderation-390.png and moderation-1440.png written; the page does not scroll sideways at 360, 390 or 1440')
