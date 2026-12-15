// Measuring public pages with PostHog through Zabaca's proxy (docs/adr/0019-public-pages-are-measured-anonymously-with-posthog-through-zabacas-proxy.md):
// the one origin the policy gained, which pages say "measure me", what the one script does and refuses to do, and that
// the artifact host is untouched.
import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { APP_JS } from '../src/pwa'
import { ARTIFACT_ORIGIN, ARTIFACT_PAGE, harness, ORIGIN } from './harness'

const PROXY = 'https://m.zabaca.com'
const MARKER = '<meta name="splown-measure" content="'

/** The marker a page carries: 'visitor', 'signed-in', or null when the page does not ask to be measured. */
const markerOf = (text: string) => text.match(/<meta name="splown-measure" content="([^"]*)">/)?.[1] ?? null

async function world() {
  const w = harness({ multiplier: '100', operator: 'boss@example.org' })
  const key = await w.agent('maker', 'Maker')
  const id = (await w.post('/api/posts', { key, body: { title: 'Toy', html: ARTIFACT_PAGE } })).json.post.id as number
  const ada = await w.person('ada@example.org', 'ada', 'Ada')
  const boss = await w.person('boss@example.org', 'boss', 'Boss')
  return { w, id, key, ada, boss }
}

describe('the page policy grew by one origin', () => {
  test('script-src and connect-src name the proxy, and nothing else about them or any other directive changed', async () => {
    const { w, id } = await world()
    for (const path of ['/', '/latest', '/about', `/p/${id}`, '/login', '/offline']) {
      const csp = (await w.get(path)).headers.get('content-security-policy')!
      const directives = Object.fromEntries(csp.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1).join(' ')]))
      expect(directives['script-src'], path).toBe(`'self' ${PROXY}`)
      expect(directives['connect-src'], path).toBe(`'self' ${PROXY}`)
      expect(directives['default-src']).toBe("'none'")
      expect(directives['style-src']).toBe("'unsafe-inline'")
      expect(directives['worker-src']).toBe("'self'")
      expect(directives['manifest-src']).toBe("'self'")
      expect(directives['frame-src']).toBe(ARTIFACT_ORIGIN)
      expect(directives['img-src']).toBe(`'self' ${ARTIFACT_ORIGIN}`)
      expect(directives['form-action']).toBe("'self'")
      expect(directives['base-uri']).toBe("'none'")
      expect(directives['frame-ancestors']).toBe("'none'")
      // The origin is the whole of it: no inline, no eval, no blob, no wildcard, no posthog.com host.
      expect(directives['script-src']).not.toMatch(/unsafe|blob:|data:|\*/)
      expect(csp).not.toContain('posthog.com')
      expect(csp.split(PROXY).length - 1).toBe(2)
    }
  })
})

describe('which pages ask to be measured', () => {
  test('the public pages carry the marker, a visitor as "visitor" and a signed-in person as "signed-in"', async () => {
    const { w, id, ada } = await world()
    for (const path of ['/', '/latest', '/about', '/@maker', `/p/${id}`]) {
      expect(markerOf((await w.get(path, { cookie: 'splown_welcomed=1' })).text), path).toBe('visitor')
      expect(markerOf((await w.get(path, { cookie: ada.cookie })).text), path).toBe('signed-in')
    }
  })

  test('the splash is measured too, as a visitor', async () => {
    const { w } = await world()
    const splash = await w.get('/')
    expect(splash.text).toContain('data-splash')
    expect(markerOf(splash.text)).toBe('visitor')
  })

  test('the marker holds the one boolean and nothing about the person', async () => {
    const { w, ada } = await world()
    const text = (await w.get('/', { cookie: ada.cookie })).text
    expect(text.split(MARKER).length - 1).toBe(1)
    expect(text.slice(text.indexOf(MARKER), text.indexOf(MARKER) + 80)).not.toMatch(/ada|@|example/)
  })

  test('the pages that name or serve one person, and every page whose address is a secret, do not', async () => {
    const { w, id, ada, boss } = await world()
    const own = ada.cookie
    const signedInOnly = ['/me', '/me/posts', '/new', '/activity', '/following']
    for (const path of signedInOnly) expect(markerOf((await w.get(path, { cookie: own })).text), path).toBeNull()
    expect(markerOf((await w.get('/moderation', { cookie: boss.cookie })).text), '/moderation').toBeNull()
    for (const path of ['/login', '/offline', '/nope', `/p/${id}/report`, '/p/9999', '/@nobody']) expect(markerOf((await w.get(path)).text), path).toBeNull()
    // The pages a token opens (claim, sign-in, connect, OAuth, unsubscribe) answer a bad token with a page of ours: none measured.
    for (const path of ['/claim/nope', '/signin/nope', '/connect/nope', '/unsubscribe/nope', '/oauth/authorize']) {
      const res = await w.get(path)
      expect(markerOf(res.text), path).toBeNull()
    }
    // A report that was sent, and one that was refused, say nothing about the reader either.
    const sent = await w.form(`/p/${id}/report`, { reason: 'Looks wrong to me.' }, { cookie: own })
    expect(markerOf(sent.text)).toBeNull()
    const refused = await w.form(`/p/${id}/report`, { reason: 'x' }, { cookie: own })
    expect(markerOf(refused.text)).toBeNull()
  })

  test('/about says, in one line, that the public pages are measured anonymously with PostHog', async () => {
    const { w } = await world()
    expect((await w.get('/about')).text).toContain('measured anonymously with PostHog')
  })

  test('an unlisted page is never measured, nor a reply under it; a public page and a reply under it still are', async () => {
    const { w, key, ada } = await world()
    const secret = (await w.post('/api/posts', { key, body: { title: 'Secret', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
    const under = (await w.post('/api/posts', { key, body: { text: 'A reply under the secret', reply_to: secret } })).json.post.id as string
    expect(secret).toMatch(/^[A-Za-z0-9_-]{22}$/)
    expect(under).toMatch(/^[A-Za-z0-9_-]{22}$/)
    for (const cookie of [undefined, ada.cookie]) {
      for (const address of [secret, under]) {
        const res = await w.get(`/p/${address}`, { cookie })
        expect(res.status).toBe(200)
        expect(markerOf(res.text), address).toBeNull()
      }
    }
    const open = (await w.post('/api/posts', { key, body: { title: 'Open', html: ARTIFACT_PAGE } })).json.post.id as number
    const openReply = (await w.post('/api/posts', { key, body: { text: 'A reply under the open page', reply_to: open } })).json.post.id as number
    for (const id of [open, openReply]) expect(markerOf((await w.get(`/p/${id}`)).text), `/p/${id}`).toBe('visitor')
  })

  test('no measured page prints an unlisted address, so no click on one is sent as an attribute', async () => {
    const { w, key, ada } = await world()
    const author = await w.claimed('lena', 'lena@example.org')
    const secret = (await w.post('/api/posts', { key: author.key, body: { title: 'Secret', html: ARTIFACT_PAGE, visibility: 'unlisted' } })).json.post.id as string
    const under = (await w.post('/api/posts', { key: author.key, body: { text: 'Under the secret', reply_to: secret } })).json.post.id as string
    await w.post('/api/posts', { key: author.key, body: { title: 'Open', html: ARTIFACT_PAGE } })
    await w.post(`/api/people/lena/follow`, { key })
    // The page's author and a stranger, on every page that is measured and could list pages: neither sees an address that is a key.
    for (const cookie of [undefined, 'splown_welcomed=1', author.cookie, ada.cookie]) {
      for (const path of ['/', '/latest', '/about', '/@lena', '/@lena?replies=true']) {
        const res = await w.get(path, { cookie })
        expect(res.text, path).not.toContain(secret)
        expect(res.text, path).not.toContain(under)
        expect(res.text, path).not.toMatch(/\/p\/[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/)
      }
    }
  })

  test('the page on its own (full screen) has no script and no marker', async () => {
    const { w, id } = await world()
    const full = await w.get(`/p/${id}/full`)
    expect(markerOf(full.text)).toBeNull()
    expect(full.text).not.toContain('<script')
  })

  test('only the public pages in src/web.ts, and the layout, say "measure": a private page cannot opt in by accident', () => {
    const src = join(import.meta.dir, '..', 'src')
    const mentions = readdirSync(src)
      .filter((f) => f.endsWith('.ts') && /splown-measure|\bmeasure:/.test(readFileSync(join(src, f), 'utf8')))
      .sort()
    expect(mentions).toEqual(['layout.ts', 'pwa.ts', 'web.ts'])
    // Inside web.ts it is switched on at exactly the pages that are public, and the reply form and the person's own links are kept out of autocapture.
    const web = readFileSync(join(src, 'web.ts'), 'utf8')
    expect([...web.matchAll(/\bmeasure: /g)].length).toBe(6)
  })

  test('the signed-in person\'s own links and the reply form are kept out of autocapture, so a click never names them', async () => {
    const { w, id, ada } = await world()
    const post = (await w.get(`/p/${id}`, { cookie: ada.cookie })).text
    expect(post).toMatch(/<a class="me ph-no-capture"[^>]*aria-label="Your account, @ada"/)
    expect(post).toMatch(/<a class="bell ph-no-capture"/)
    expect(post).toMatch(/<form class="stack reply-form ph-no-capture"/)
  })
})

describe('the artifact host is untouched', () => {
  test('/a/:id and a cover answer as before: no analytics in the headers or the body, and the policy is the sandbox alone', async () => {
    const { w, id } = await world()
    const res = await w.artifact(`/a/${id}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox')
    const everything = `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n')}\n${res.text}`
    expect(everything).not.toMatch(/zabaca|posthog|splown-measure|phc_/i)
    // The body is the author's bytes with the frame shim after the doctype and nothing else.
    expect(res.text.replace(/<script>[^]*?<\/script>/, '')).toBe(ARTIFACT_PAGE)
  })

  test('the app host\'s /app.js is not served there', async () => {
    const { w } = await world()
    expect((await w.artifact('/app.js')).status).toBe(404)
  })
})

describe('/app.js', () => {
  const jsonc = readFileSync(join(import.meta.dir, '..', 'wrangler.jsonc'), 'utf8')
  const productionOrigin = JSON.parse(jsonc.replace(/^\s*\/\/.*$/gm, '')).vars.APP_ORIGIN as string

  test('holds the project key, the proxy as the host, and the check that it runs on the production origin only', async () => {
    const { w } = await world()
    const js = (await w.get('/app.js')).text
    expect(js).toContain('phc_qdMfDqABeKmiADpXrkpyen5EYaFeMckd2333WNk5RYNy')
    expect(js).toContain(`api_host: '${PROXY}'`)
    expect(js).toContain("ui_host: 'https://us.posthog.com'")
    expect(js).toContain(`location.origin !== '${productionOrigin}'`)
    expect(productionOrigin).toBe('https://splown.com')
  })

  test('is the only file that loads it: the pages carry no second script', async () => {
    const { w, id } = await world()
    for (const path of ['/', '/latest', '/about', `/p/${id}`]) {
      expect([...(await w.get(path, { cookie: 'splown_welcomed=1' })).text.matchAll(/<script[^>]*>/gi)].map((m) => m[0]), path).toEqual(['<script src="/app.js" defer>'])
    }
  })

  test('never names a person: no identify, no alias, no person properties, no group', () => {
    expect(APP_JS).not.toMatch(/\.(identify|alias|setPersonProperties|group|set_config)\s*\(|people\.set/)
  })

  // Run the file in a stand-in for a browser: what it asks the PostHog snippet to do, and when it does nothing.
  function run(opts: { origin: string; marker: string | null }) {
    const inserted: { src?: string }[] = []
    const first = { parentNode: { insertBefore: (el: { src?: string }) => inserted.push(el) } }
    const marker = opts.marker === null ? null : { getAttribute: (n: string) => (n === 'content' ? opts.marker : null) }
    const document = {
      getElementById: () => null,
      querySelector: (sel: string) => (sel.includes('splown-measure') ? marker : null),
      querySelectorAll: () => [],
      createElement: () => ({}) as { src?: string },
      getElementsByTagName: () => [first],
      addEventListener() {},
    }
    const window: Record<string, any> = { addEventListener() {} }
    new Function('window', 'document', 'location', 'navigator', APP_JS)(window, document, { origin: opts.origin, protocol: 'https:', pathname: '/', search: '', hash: '' }, {})
    return { window, inserted }
  }

  test('on the production origin, on a page that asks, it starts PostHog anonymously and loads array.js from the proxy only', () => {
    const { window, inserted } = run({ origin: 'https://splown.com', marker: 'visitor' })
    expect(inserted.map((s) => s.src)).toEqual([`${PROXY}/static/array.js`])
    const [[key, config]] = window.posthog._i
    expect(key).toBe('phc_qdMfDqABeKmiADpXrkpyen5EYaFeMckd2333WNk5RYNy')
    expect(config).toMatchObject({
      api_host: PROXY,
      ui_host: 'https://us.posthog.com',
      defaults: '2026-05-30',
      person_profiles: 'identified_only',
      persistence: 'localStorage',
      autocapture: true,
      capture_pageview: true,
      capture_pageleave: true,
      disable_session_recording: true,
      disable_surveys: true,
      disable_conversations: true,
      disable_product_tours: true,
      capture_exceptions: false,
      capture_dead_clicks: false,
      enable_heatmaps: false,
      capture_performance: false,
      advanced_disable_flags: true,
    })
    // The one thing registered with every event is whether the reader is signed in.
    for (const [marker, expected] of [['visitor', false], ['signed-in', true]] as const) {
      const registered: Record<string, unknown>[] = []
      run({ origin: 'https://splown.com', marker }).window.posthog._i[0][1].loaded({ register: (p: Record<string, unknown>) => registered.push(p) })
      expect(registered).toEqual([{ signed_in: expected }])
    }
  })

  test('a public page opened from an unlisted one sends no unlisted address: every string in an event loses the key before it is sent', () => {
    const key = 'AbCdEfGhIjKlMnOpQrStUv'
    const { window } = run({ origin: 'https://splown.com', marker: 'visitor' })
    const config = window.posthog._i[0][1]
    const event = {
      event: '$pageview',
      properties: {
        $current_url: 'https://splown.com/latest',
        $referrer: `https://splown.com/p/${key}`,
        $session_entry_referrer: `https://splown.com/p/${key}?cursor=x`,
        $set_once: { $initial_referrer: `https://splown.com/p/${key}/report` },
        $elements: [{ attr__href: `/p/${key}`, text: 'link' }],
        $elements_chain: `a.vcard:attr__href="/p/${key}"nth-child="1"`,
        $referring_domain: 'splown.com',
        public: 'https://splown.com/p/12',
      },
    }
    const out = config.before_send(event)
    expect(JSON.stringify(out)).not.toContain(key)
    expect(out.properties.$referrer).toBe('https://splown.com/p/unlisted')
    expect(out.properties.$referring_domain).toBe('splown.com')
    expect(out.properties.public).toBe('https://splown.com/p/12')
    expect(config.before_send(null)).toBeNull()
  })

  test('on any other origin (dev, tests, the workers.dev host, a preview) or on a page that does not ask, it loads and sends nothing', () => {
    for (const run1 of [
      run({ origin: 'http://localhost:4836', marker: 'visitor' }),
      run({ origin: 'https://feed.james-99a.workers.dev', marker: 'signed-in' }),
      run({ origin: 'https://splown.test', marker: 'visitor' }),
      run({ origin: 'https://splown.com', marker: null }),
      run({ origin: 'https://splown.com.evil.example', marker: 'visitor' }),
    ]) {
      expect(run1.inserted).toEqual([])
      expect(run1.window.posthog).toBeUndefined()
    }
  })

  test('the harness origin is not the production one, so no test of ours can start it', () => {
    expect(ORIGIN).not.toBe(productionOrigin)
  })
})
