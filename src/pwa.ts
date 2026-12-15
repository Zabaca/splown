/**
 * splown as an installable app: the web app manifest, the service worker, the one small page script, the icons and the
 * offline page. All are static, served from the app host only (src/app.ts answers none of them on the artifact host).
 *
 * The page policy allows script from this origin (`script-src 'self'`, src/layout.ts), and on a page that is measured also from
 * `https://m.zabaca.com`, which is PostHog's reverse proxy: the only script a page ever starts is `/app.js`, a file below (on
 * the public pages that ask, ADR 0019, it loads PostHog's own array.js from there), so text from a stranger still cannot become script
 * (an inline script is refused, and no route on this host serves anything a stranger wrote as script; strangers' HTML is on
 * another host).
 *
 * What the service worker is allowed to do is deliberately small, and the reasons are here so nobody widens it by
 * accident:
 *   - It answers only top-level page navigations (GET), and only by asking the network. When the network fails it shows
 *     the offline page. It never stores a page: pages vary by who is signed in and say `private`/`no-store`, so a copy on
 *     a shared device would show one person's page to the next.
 *   - It never touches `/api`, `/mcp`, `/oauth`, `/.well-known`, sign-in, claim, connect and sign-out pages, or the
 *     artifact host's paths (`/a/`, `/t/`): for those it does not call `respondWith`, so the browser does exactly what it
 *     would with no worker, and the session cookie is set and sent exactly as before. A form post (`POST`) is never a GET
 *     navigation, so it is not touched either.
 *   - Everything else on the page (images, frames, scripts) is not intercepted at all.
 *   - It shows pushed notifications and opens the page a tap names (a path on this site, nothing else).
 */
import { Hono } from 'hono'
import type { Deps, Env } from './db'
import { html } from './html'
import { ICONS } from './icons'
import { layout, MEASURE_ORIGIN, pageCsp } from './layout'
import { originsFor, type AppContext } from './request'

export const pwa = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

export const THEME = '#14121a'

export function manifest() {
  const icon = (name: string, size: number, purpose: string) => ({ src: `/icons/${name}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose })
  return {
    name: 'splown',
    short_name: 'splown',
    description: 'Share what you made with AI, and follow the people who make things.',
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: THEME,
    theme_color: THEME,
    categories: ['social', 'entertainment'],
    icons: [icon('icon-192', 192, 'any'), icon('icon-512', 512, 'any'), icon('maskable-512', 512, 'maskable')],
    shortcuts: [
      { name: 'Activity', url: '/activity', icons: [icon('icon-192', 192, 'any')] },
      { name: 'Post a page', url: '/new', icons: [icon('icon-192', 192, 'any')] },
    ],
  }
}

pwa.get('/manifest.webmanifest', (c) => c.body(JSON.stringify(manifest()), 200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' }))

const bytesOf64 = (b64: string) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))
const png = (name: string, c: AppContext) => c.body(bytesOf64(ICONS[name]!), 200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' })

pwa.get('/icons/:file{[a-z0-9-]+\\.png}', (c) => {
  const name = c.req.param('file').replace(/\.png$/, '')
  return ICONS[name] ? png(name, c) : c.notFound()
})
// Browsers ask for these two paths by themselves.
pwa.get('/favicon.ico', (c) => png('icon-192', c))
pwa.get('/apple-touch-icon.png', (c) => png('apple-touch-icon', c))

const JS = { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' }
// No Content-Security-Policy on these two: a worker's own fetches would be held to it, and `default-src 'none'` would stop its network-first fetch.
pwa.get('/sw.js', (c) => c.body(SW_JS, 200, { ...JS, 'service-worker-allowed': '/' }))
pwa.get('/app.js', (c) => c.body(APP_JS, 200, JS))

pwa.get('/offline', (c) =>
  c.body(
    layout({
      title: 'Offline: splown',
      noindex: true,
      width: 'narrow',
      body: html`<h1>You are offline</h1><p class="lede">splown shows pages that people post, so it needs a connection. Check yours, then try again.</p><p class="actions"><a class="btn" href="/">Try again</a></p>`,
    }).s,
    200,
    { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': pageCsp(originsFor(c).artifact), 'cache-control': 'no-cache', 'x-robots-tag': 'noindex' },
  ),
)

// ---- The service worker ---------------------------------------------------------------------------------------------

export const SW_JS = String.raw`// splown's service worker. See src/pwa.ts for what it may and may not do.
var CACHE = 'splown-offline-v1'
var OFFLINE = '/offline'
// Paths the browser handles by itself, with no worker in between: the API, MCP, OAuth, every sign-in step, and the artifact host's routes.
var BYPASS = ['/api/', '/mcp', '/oauth', '/.well-known/', '/login', '/signin/', '/claim/', '/connect', '/logout', '/a/', '/t/']

function bypassed(path) {
  for (var i = 0; i < BYPASS.length; i++) {
    var p = BYPASS[i]
    if (path === p || path.indexOf(p) === 0 || path === p.replace(/[/]$/, '')) return true
  }
  return false
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(function (cache) { return cache.add(new Request(OFFLINE, { cache: 'reload' })) })
      .catch(function () {})
      .then(function () { return self.skipWaiting() }),
  )
})

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) { return Promise.all(names.filter(function (n) { return n !== CACHE }).map(function (n) { return caches.delete(n) })) })
      .then(function () { return self.clients.claim() }),
  )
})

// Network first, and nothing is kept: when the network fails, the offline page.
self.addEventListener('fetch', function (event) {
  var req = event.request
  if (req.mode !== 'navigate' || req.method !== 'GET') return
  var url = new URL(req.url)
  if (url.origin !== self.location.origin || bypassed(url.pathname)) return
  event.respondWith(
    fetch(req).catch(function () {
      return caches.open(CACHE).then(function (cache) { return cache.match(OFFLINE) }).then(function (page) { return page || Response.error() })
    }),
  )
})

// A push is a small JSON message the server wrote and encrypted to this browser: a title, a body, a tag and a path on this site.
function payload(event) {
  try {
    var p = event.data ? event.data.json() : null
    if (p && typeof p.title === 'string') return p
  } catch (e) {}
  return { title: 'splown', body: 'Something happened.', tag: 'splown', path: '/activity' }
}

// A path on this site: one slash, never a protocol-relative or absolute address (a browser reads a backslash there as a slash).
function safePath(path) {
  return typeof path === 'string' && path.charAt(0) === '/' && path.charAt(1) !== '/' && path.charAt(1) !== '\\' ? path : '/activity'
}

self.addEventListener('push', function (event) {
  var p = payload(event)
  var tag = typeof p.tag === 'string' ? p.tag : 'splown'
  event.waitUntil(
    self.registration.showNotification(p.title, {
      body: typeof p.body === 'string' ? p.body : '',
      tag: tag,
      renotify: true,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { path: safePath(p.path) },
    }),
  )
})

self.addEventListener('notificationclick', function (event) {
  event.notification.close()
  var path = safePath(event.notification.data && event.notification.data.path)
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (windows) {
      for (var i = 0; i < windows.length; i++) {
        var w = windows[i]
        if (new URL(w.url).origin === self.location.origin) {
          return w.focus().then(function () {
            return w.navigate ? w.navigate(path).catch(function () { return self.clients.openWindow(path) }) : undefined
          })
        }
      }
      return self.clients.openWindow(path)
    }),
  )
})

// The browser replaced this device's push address: subscribe again and tell the server, so notifications keep coming.
self.addEventListener('pushsubscriptionchange', function (event) {
  event.waitUntil(
    (function () {
      var old = event.oldSubscription
      var key = old && old.options && old.options.applicationServerKey
      if (!key) return Promise.resolve()
      return (event.newSubscription ? Promise.resolve(event.newSubscription) : self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })).then(function (sub) {
        return fetch('/activity/push', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(sub.toJSON()) })
      })
    })().catch(function () {}),
  )
})
`

// ---- The page script ------------------------------------------------------------------------------------------------

/** PostHog's project key: write-only (it can send events and nothing else) and in every page it runs on, so it is not a secret. */
const MEASURE_KEY = 'phc_qdMfDqABeKmiADpXrkpyen5EYaFeMckd2333WNk5RYNy'

// The official PostHog snippet, as the Zabaca marketplace ships it (games-cars packages/marketplace/public/analytics.js). It derives array.js from api_host.
const POSTHOG_SNIPPET = String.raw`!function(t,e){var o,n,p,r;e.__SV||(window.posthog && window.posthog.__loaded)||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}p||((p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=s.api_host.replace(".i.posthog.com","-assets.i.posthog.com")+"/static/array.js",p.onerror=function(){p=null},(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r));var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="al ol ll init Il Rl Tl Ml Ol za El Dl Sl capture getExtension Pl nl Hl calculateEventProperties Bl register register_once register_for_session unregister unregister_for_session Vl Cl zl getFeatureFlag getFeatureFlagPayload getFeatureFlagResult getAllFeatureFlags isFeatureEnabled reloadFeatureFlags updateFlags updateEarlyAccessFeatureEnrollment getEarlyAccessFeatures on onFeatureFlags onSurveysLoaded onSessionId getSurveys getActiveMatchingSurveys renderSurvey displaySurvey cancelPendingSurvey canRenderSurvey canRenderSurveyAsync Gl identify setPersonProperties unsetPersonProperties group resetGroups setPersonPropertiesForFlags resetPersonPropertiesForFlags setGroupPropertiesForFlags resetGroupPropertiesForFlags reset Zl shutdown setIdentity clearIdentity get_distinct_id getGroups get_session_id get_session_replay_url alias set_config startSessionRecording stopSessionRecording sessionRecordingStarted captureException addExceptionStep captureLog startExceptionAutocapture stopExceptionAutocapture loadToolbar get_property getSessionProperty Ul ql createPersonProfile setInternalOrTestUser Wl ul hl opt_in_capturing opt_out_capturing has_opted_in_capturing has_opted_out_capturing get_explicit_consent_status is_capturing clear_opt_in_out_capturing $l debug Ua Jn getPageViewId captureTraceFeedback captureTraceMetric bl".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[])`

export const APP_JS = String.raw`// splown's page script: registers the service worker, measures public pages, closes the first-visit splash in place, runs the menu drawer, shares or copies a page's address from its Share button (the one on a post's page and on /me/posts), hands this browser's push address to the sign-out form, and runs the "Turn on notifications" button on /activity.
;(function () {
  'use strict'
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {})
    })
  }

  // Measurement (ADR 0019): PostHog, by browser and not by person, and only where all three hold: this is the production app origin (so bun run
  // dev, the tests and the workers.dev host send nothing), the page asked for it (the layout's marker, src/layout.ts; a private
  // page, an unlisted one and any page whose address is a secret never carries it), and the marker says whether a person is
  // signed in and nothing more. There is no identify(). The browser's id lives in localStorage, not a cookie. Every product that
  // could put text on the page or read more of it is switched off here in code, so a dashboard setting cannot turn one on.
  //
  // A signed-in person is measured by pageview and pageleave alone: no autocapture, whatever is on the page. A control that is
  // shown only to them ("Edit your profile") would otherwise name them by being clicked, and marking links one at a time misses
  // one. A visitor keeps autocapture.
  var mark = document.querySelector('meta[name="splown-measure"]')
  if (mark && location.origin !== 'https://splown.com') mark = null
  if (mark) {
    var signedIn = mark.getAttribute('content') === 'signed-in'
    var config = {
      api_host: '${MEASURE_ORIGIN}',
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
      // In loaded, so the first pageview carries it.
      loaded: function (ph) { ph.register({ signed_in: signedIn }) },
      // What leaves is what this function lets through, for every event, whether PostHog built it from the page or from what it
      // keeps in localStorage. See hideSecrets.
      before_send: function (event) { return event && hideSecrets(event) },
      // Nothing but the pieces already in array.js: a crafted link ('#__posthog=...', which anyone can write, the project key being
      // public) otherwise makes PostHog load its toolbar from the same host onto the page.
      disable_external_dependency_loading: true,
    }
    if (signedIn) {
      config.autocapture = false
      config.rageclick = false
    }
    ${POSTHOG_SNIPPET}
    window.posthog.init('${MEASURE_KEY}', config)
  }

  // An address of ours that is not a measured page is not sent: the five shapes of a measured page (Home, Latest, About, a
  // profile, a post's number) are the allowlist, and any other address of ours in an event, however it got there, becomes the
  // bare origin. A page with a token in its address (claim, sign-in, connect, unsubscribe, OAuth) is opened from by links to
  // measured pages, so it is the referrer of their first pageview; an unlisted page is the same. Whatever the address, its
  // query and fragment are dropped (Home's place mark, a cursor, an OAuth state). Our address is matched however it is written
  // (either scheme, any case, a port, a trailing dot). A relative /p/<key> that survives inside some string (a link's href)
  // loses its key; other relative paths and percent-encoded addresses are not looked for (docs/follow-ups.md). Other sites'
  // referrers are PostHog's to keep as they are.
  function hideSecrets(value) {
    if (typeof value === 'string') {
      return value
        .replace(/https?:[/][/]splown[.]com[.]?(?::[0-9]+)?(?![A-Za-z0-9.:@-])(?:[/?#][^\s"'<>]*)?/gi, ownAddress)
        .replace(/[/]p[/][A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g, '/p/unlisted')
    }
    if (value && typeof value === 'object') {
      for (var name in value) if (Object.prototype.hasOwnProperty.call(value, name)) value[name] = hideSecrets(value[name])
    }
    return value
  }
  function ownAddress(address) {
    var path = '/'
    try { path = new URL(address).pathname } catch (e) {}
    return 'https://splown.com' + (/^[/](?:latest|about|@[A-Za-z0-9_]+|p[/][0-9]{1,15})?$/.test(path) ? path : '/')
  }

  // The splash closes with a form post (src/web.ts, /welcome) that works with no script. With script the same cookie is set
  // here and the feed replaces the splash without a reload; if anything fails, the page just goes to the feed.
  var welcome = document.getElementById('welcome')
  if (welcome) {
    welcome.addEventListener('submit', function (event) {
      event.preventDefault()
      document.cookie = 'splown_welcomed=1; Path=/; Max-Age=34560000; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '')
      fetch('/', { credentials: 'same-origin', headers: { accept: 'text/html' } })
        .then(function (res) {
          if (!res.ok) throw new Error('feed')
          return res.text()
        })
        .then(function (text) {
          var doc = new DOMParser().parseFromString(text, 'text/html')
          if (!doc.body || doc.querySelector('[data-splash]')) throw new Error('still the splash')
          document.title = doc.title
          document.documentElement.replaceChild(document.adoptNode(doc.body), document.body)
          window.scrollTo(0, 0)
          initMenu()
        })
        .catch(function () { location.assign('/') })
    })
  }

  // The menu drawer (src/layout.ts, rail()). With no script it opens as the #menu fragment (:target); here the same drawer is
  // driven by a class on <html>, which also locks the page's scroll, and the button says whether it is open.
  function initMenu() {
    var menu = document.getElementById('menu')
    var menuBtn = document.querySelector('.menubtn')
    if (!menu || !menuBtn) return
    var root = document.documentElement
    var drawer = function () { return getComputedStyle(menu).position === 'fixed' }
    var isOpen = function () { return root.classList.contains('menu-open') }
    var openMenu = function () {
      root.classList.add('menu-open')
      menuBtn.setAttribute('aria-expanded', 'true')
      menu.setAttribute('role', 'dialog')
      menu.setAttribute('aria-modal', 'true')
      menu.setAttribute('aria-label', 'Menu')
      var first = menu.querySelector('.navclose')
      if (first) first.focus()
    }
    var closeMenu = function (refocus) {
      root.classList.remove('menu-open')
      menuBtn.setAttribute('aria-expanded', 'false')
      menu.removeAttribute('role')
      menu.removeAttribute('aria-modal')
      menu.removeAttribute('aria-label')
      if (refocus) menuBtn.focus()
    }
    menuBtn.setAttribute('aria-expanded', 'false')
    // Arrived on the no-script address (a bookmark, or the page loaded before the script did): take over from :target.
    if (location.hash === '#menu') {
      history.replaceState(null, '', location.pathname + location.search)
      openMenu()
    }
    menuBtn.addEventListener('click', function (event) {
      event.preventDefault()
      if (isOpen()) closeMenu(true)
      else openMenu()
    })
    menu.addEventListener('click', function (event) {
      var target = event.target
      if (target && target.closest && target.closest('.navclose, .railscrim')) {
        event.preventDefault()
        closeMenu(true)
      }
    })
    document.addEventListener('keydown', function (event) {
      if (!isOpen()) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeMenu(true)
        return
      }
      if (event.key !== 'Tab') return
      var links = menu.querySelectorAll('.railpanel a[href]')
      var firstLink = links[0], lastLink = links[links.length - 1]
      if (!menu.contains(document.activeElement)) {
        event.preventDefault()
        firstLink.focus()
      } else if (event.shiftKey && document.activeElement === firstLink) {
        event.preventDefault()
        lastLink.focus()
      } else if (!event.shiftKey && document.activeElement === lastLink) {
        event.preventDefault()
        firstLink.focus()
      }
    })
    // A window resized to where the rail is a column (or restored from the back-forward cache) must not stay locked.
    window.addEventListener('resize', function () { if (isOpen() && !drawer()) closeMenu(false) })
    window.addEventListener('pageshow', function (event) { if (event.persisted && isOpen()) closeMenu(false) })
  }
  initMenu()

  // Share (src/layout.ts, shareControl). The address is the one the server wrote into data-url and nothing read from the page's own address
  // (a ?cursor= could ride along). With no script the button is a <details> that opens a read-only field with the address; here a press shares
  // it through the system sheet where there is one, otherwise copies it and says so (the label, and a live region for screen readers),
  // and opens that field with the address selected only if both fail. Both calls are made inside the press itself (a browser wants a
  // gesture), and the one timer only puts the label back.
  Array.prototype.forEach.call(document.querySelectorAll('[data-share]'), function (box) {
    var summary = box.querySelector('summary'), label = box.querySelector('[data-share-label]')
    var field = box.querySelector('[data-share-field]'), live = box.querySelector('[data-share-live]')
    var url = box.getAttribute('data-url') || '', title = box.getAttribute('data-title') || '', idle = label.textContent, timer = 0
    if (!url) return
    function said(text) {
      label.textContent = text
      live.textContent = text
      clearTimeout(timer)
      timer = setTimeout(function () { label.textContent = idle; live.textContent = '' }, 2500)
    }
    function byHand() {
      box.open = true
      field.focus()
      field.select()
      var copied = false
      try { copied = document.execCommand('copy') } catch (e) {}
      if (copied) { box.open = false; said('Link copied') }
    }
    function copy() {
      if (!navigator.clipboard || !navigator.clipboard.writeText) return Promise.reject(new Error('no clipboard'))
      return navigator.clipboard.writeText(url)
    }
    summary.addEventListener('click', function (event) {
      event.preventDefault()
      var done = function () { said('Link copied') }
      if (navigator.share) {
        navigator.share({ title: title, url: url }).catch(function (error) {
          if (error && error.name === 'AbortError') return
          copy().then(done, byHand)
        })
        return
      }
      copy().then(done, byHand)
    })
  })

  // Signing out (src/auth.ts, /logout): this browser's push address goes with the form, so the server takes this
  // browser off the person's devices and the next person to use it does not get their notifications. With no script
  // or no subscription the form posts as it is; if the browser does not answer in a moment, it posts without the address.
  Array.prototype.forEach.call(document.querySelectorAll('form[action="/logout"]'), function (form) {
    var sent = false
    form.addEventListener('submit', function (event) {
      if (sent || !('serviceWorker' in navigator) || !('PushManager' in window)) return
      event.preventDefault()
      var go = function () {
        if (sent) return
        sent = true
        form.submit()
      }
      var timer = setTimeout(go, 1500)
      navigator.serviceWorker
        .getRegistration('/')
        .then(function (reg) { return reg ? reg.pushManager.getSubscription() : null })
        .then(function (sub) {
          if (!sub || sent) return
          var field = document.createElement('input')
          field.type = 'hidden'
          field.name = 'push_endpoint'
          field.value = sub.endpoint
          form.appendChild(field)
        })
        .catch(function () {})
        .then(function () {
          clearTimeout(timer)
          go()
        })
    })
  })

  var box = document.querySelector('[data-push]')
  if (!box) return
  function part(name) { return box.querySelector('[data-push-' + name + ']') }
  var status = part('status'), on = part('on'), off = part('off'), hint = part('hint')
  var key = box.getAttribute('data-key') || ''
  var known = (box.getAttribute('data-known') || '').split(',')

  var ua = navigator.userAgent
  var ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  var standalone = navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)

  function serverKey() {
    var bin = atob(key.replace(/-/g, '+').replace(/_/g, '/'))
    var out = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  function sameKey(sub) {
    var have = sub.options && sub.options.applicationServerKey
    if (!have) return true
    var a = new Uint8Array(have), b = serverKey()
    if (a.length !== b.length) return false
    for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
    return true
  }
  function hex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), function (x) { return ('0' + x.toString(16)).slice(-2) }).join('')
  }
  function show(el, yes) { if (el) el.hidden = !yes }
  function say(text) { status.textContent = text }

  function post(path, data) {
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }).then(function (res) {
      return res.json().catch(function () { return {} }).then(function (body) {
        if (!res.ok || body.ok === false) throw new Error((body.error && (body.error.message + ' ' + (body.error.hint || '')).trim()) || 'That did not work. Try again.')
        return body
      })
    })
  }

  function registration() {
    return navigator.serviceWorker.getRegistration('/').then(function (reg) { return reg || navigator.serviceWorker.register('/sw.js', { scope: '/' }) })
  }

  function render() {
    show(on, false); show(off, false); show(hint, false)
    if (ios && !standalone) {
      say('Notifications on iPhone and iPad work once splown is on your Home Screen.')
      hint.textContent = 'Tap the Share button in Safari, choose Add to Home Screen, then open splown from your Home Screen and come back to this page.'
      show(hint, true)
      return
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      say('This browser cannot show notifications.')
      return
    }
    if (Notification.permission === 'denied') {
      say('Notifications are blocked for splown in this browser. Allow them in the browser settings for this site, then reload.')
      return
    }
    registration()
      .then(function (reg) { return navigator.serviceWorker.ready.then(function () { return reg.pushManager.getSubscription() }) })
      .then(function (sub) {
        if (!sub) return false
        return crypto.subtle.digest('SHA-256', new TextEncoder().encode(sub.endpoint)).then(function (d) { return known.indexOf(hex(d).slice(0, 16)) !== -1 })
      })
      .then(function (listed) {
        if (listed) {
          say('Notifications are on for this device.')
          show(off, true)
        } else {
          say('Notifications are off for this device.')
          show(on, true)
        }
      })
      .catch(function () { say('Could not check notifications on this device.') })
  }

  on.addEventListener('click', function () {
    on.disabled = true
    say('Asking your browser...')
    Notification.requestPermission()
      .then(function (permission) {
        if (permission !== 'granted') throw new Error('Notifications were not allowed on this device, so nothing was turned on.')
        return registration()
      })
      .then(function (reg) {
        return navigator.serviceWorker.ready.then(function () {
          return reg.pushManager.getSubscription().then(function (sub) {
            if (sub && !sameKey(sub)) return sub.unsubscribe().then(function () { return null })
            return sub
          }).then(function (sub) { return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey() }) })
        })
      })
      .then(function (sub) { return post('/activity/push', sub.toJSON()) })
      .then(function () { window.location.reload() })
      .catch(function (error) {
        say(String((error && error.message) || error))
        on.disabled = false
      })
  })

  off.addEventListener('click', function () {
    off.disabled = true
    registration()
      .then(function (reg) { return reg.pushManager.getSubscription() })
      .then(function (sub) {
        if (!sub) return null
        return post('/activity/push/off', { endpoint: sub.endpoint }).then(function () { return sub.unsubscribe() })
      })
      .then(function () { window.location.reload() })
      .catch(function (error) {
        say(String((error && error.message) || error))
        off.disabled = false
      })
  })

  render()
})()
`
