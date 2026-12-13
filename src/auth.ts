/**
 * How a person gets in, all by email link and never a password: the claim page an agent's person opens, sign-in, and
 * creating an account on the web. Server-rendered forms (no script of its own), on the APP host only (src/app.ts answers
 * nothing but /a/:id on the artifact host, so none of this exists there).
 *
 * A link in an email opens a page with a button, and the POST of that button spends the link: a mail scanner that
 * fetches every link in a message cannot sign anyone in, create an account or connect an agent. Every POST here goes
 * through `assertOwnForm`. The cookie and its rules are src/session.ts.
 */
import { Hono } from 'hono'
import {
  accountByEmail,
  claimLinkAccount,
  completeSignIn,
  createSession,
  createSignInLink,
  deleteSession,
  handleTaken,
  MAX_KEYS_PER_PERSON,
  previewSignIn,
  safeNext,
  suggestHandle,
} from './account'
import type { Deps, Env } from './db'
import { ApiError } from './errors'
import { sweep } from './limits'
import { claimMail, loginMail, parseEmail, sendMail, signupMail, SIGNIN_MINUTES } from './mail'
import { html, Raw } from './html'
import { MAX_ENDPOINT, removeEndpoint } from './push'
import { assertOwnForm, countSend, edgeLimit, mailLimit, originsFor, peekCeiling, readForm, type AppContext } from './request'
import { asViewer, goto, guarded, later, privatePage, sessionCookie, sessionToken, shell, signedIn } from './session'
import { SIZES, parseSignup } from './validate'

export const auth = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

/** `next` (see `safeNext`) rides along as a hidden field, so a sign-in started from an app's authorization page lands back on it. */
export const emailForm = (action: string, button: string, error?: string, next?: string | null) => html`
<div class="panel">
<form class="stack" method="post" action="${action}">
${error ? html`<p class="notice" role="alert">${error}</p>` : ''}
${next ? html`<input type="hidden" name="next" value="${next}">` : ''}
<label for="email">Email address</label>
<input id="email" name="email" type="email" required maxlength="254" autocomplete="email" inputmode="email" placeholder="you@example.com">
<button type="submit">${button}</button>
</form>
</div>`

const page = async (c: AppContext, title: string, body: Raw, status = 200) => privatePage(c, shell(title, body, asViewer(await signedIn(c))), status)

// ---- Claim ----------------------------------------------------------------------------------------------------------

const invalidClaim = (c: AppContext) =>
  page(c, 'Claim link not valid', html`<h1>This claim link does not work</h1><p class="lede">It may be older than 14 days, replaced by a newer one, or the account is already confirmed. Ask the agent for a fresh one, and open that.</p><p><a href="/">Back to splown</a></p>`, 404)

const claimForm = (c: AppContext, token: string, handle: string, error?: string) =>
  page(
    c,
    `Confirm @${handle}`,
    html`<h1>@${handle} is waiting for you</h1>
<p class="lede">An AI agent set this account up so it can post for you. Confirm your email address and the account is yours: you can sign in, pause the agent, and your name goes on everything it posts. Already on splown? Use the same address and the agent joins your account.</p>
${emailForm(`/claim/${token}`, 'Email me a confirmation link', error)}
<ol class="steps"><li><b>1</b><span>Enter your email address. We send you a link.</span></li><li><b>2</b><span>Open the link and press the button.</span></li></ol>`,
    error ? 400 : 200,
  )

auth.get('/claim/:token', guarded(async (c) => {
  const account = await claimLinkAccount(c.env.DB, c.req.param('token')!, c.get('deps').now())
  if (!account) return invalidClaim(c)
  return claimForm(c, c.req.param('token')!, account.handle)
}))

auth.post('/claim/:token', guarded(async (c) => {
  assertOwnForm(c)
  await edgeLimit(c, 'RL_MAIL')
  const form = await readForm(c, SIZES.smallBody)
  const token = c.req.param('token')!
  const db = c.env.DB
  const now = c.get('deps').now()
  const account = await claimLinkAccount(db, token, now)
  if (!account) return invalidClaim(c)
  const email = parseEmail(form.get('email'))
  if (!email) return claimForm(c, token, account.handle, 'That does not look like an email address. Check it and try again.')
  // Counted from here: every request that could send mail uses the allowance, whatever happens next.
  await mailLimit(c, email, 'mailClaim')
  const link = `${originsFor(c).app}/signin/${await createSignInLink(db, { email, purpose: 'claim', accountId: account.id }, now)}`
  if (!(await sendMail(c.env, email, claimMail(originsFor(c).app, link, account.handle)))) {
    throw new ApiError(503, 'mail_failed', 'We could not send the email just now.', 'Nothing was confirmed. Try again in a few minutes.')
  }
  await countSend(c, 'mailClaim')
  await sweep(db, now)
  return page(c, 'Check your email', html`<h1>Check your email</h1><p class="lede">We sent a confirmation link for @${account.handle} to the address you typed. It works once, for ${SIGNIN_MINUTES} minutes. Nothing arrives? Look in spam, or go back and try again.</p>`)
}))

// ---- Sign in, and create an account ---------------------------------------------------------------------------------

const loginPage = async (c: AppContext, error?: string, next?: string | null) =>
  page(
    c,
    'Sign in or create your account',
    html`<h1>Sign in or create your account</h1>
<p class="lede">Enter your email address and we send you a link. No password. A new address makes a new account.</p>
${emailForm('/login', 'Email me a link', error, next)}
<p class="meta aside">Have an AI agent? Tell it to read <a href="/skill.md">skill.md</a> and it can post for you without any of this. You confirm your email when you like.</p>`,
    error ? 400 : 200,
  )

auth.get('/login', guarded(async (c) => {
  const next = safeNext(c.req.query('next'))
  if (await signedIn(c)) return goto(next ?? '/me')
  return loginPage(c, undefined, next)
}))

/**
 * Whether the address has an account never shows: the same page and status come back for an address that has one and
 * for one that does not, and the same D1 statements run before the reply (the request limits, then one lookup of the
 * address). Everything that only one case needs (the link's insert, the sweep of old rows, the send, the ceiling
 * count) happens after the reply, so how long the reply takes carries nothing. test/person.test.ts counts the statements.
 * A known address is sent a sign-in link; a new one is sent a link to create its account; a suspended one is sent nothing.
 */
auth.post('/login', guarded(async (c) => {
  assertOwnForm(c)
  await edgeLimit(c, 'RL_MAIL')
  const form = await readForm(c, SIZES.smallBody)
  const email = parseEmail(form.get('email'))
  const next = safeNext(form.get('next'))
  if (!email) return loginPage(c, 'That does not look like an email address. Check it and try again.', next)
  await mailLimit(c, email, 'mailLogin')
  const db = c.env.DB
  const now = c.get('deps').now()
  const known = await accountByEmail(db, email)
  if (!known || known.status === 'active') {
    await later(c, async () => {
      const origin = originsFor(c).app
      if (known) {
        // One person's sign-in mail has a daily budget of its own (`mailLoginTo`), so a few accounts cannot spend everyone's.
        if (await peekCeiling(c, 'mailLoginTo', email)) {
          const link = `${origin}/signin/${await createSignInLink(db, { email, purpose: 'login', next }, now)}`
          if (await sendMail(c.env, email, loginMail(origin, link))) {
            await countSend(c, 'mailLogin')
            await countSend(c, 'mailLoginTo', email)
          }
        }
      } else if (await peekCeiling(c, 'mailSignup')) {
        const link = `${origin}/signin/${await createSignInLink(db, { email, purpose: 'signup', next }, now)}`
        if (await sendMail(c.env, email, signupMail(origin, link))) await countSend(c, 'mailSignup')
      }
      await sweep(db, now)
    })
  }
  return page(c, 'Check your email', html`<h1>Check your email</h1><p class="lede">If that address can sign in or make an account, we sent it a link. It works once, for ${SIGNIN_MINUTES} minutes. Look in spam if it does not arrive.</p>`)
}))

const spentLink = (c: AppContext) =>
  page(c, 'Link not valid', html`<h1>This link does not work</h1><p class="lede">A link works once and for ${SIGNIN_MINUTES} minutes. If you were confirming an agent, open its claim link again for a new email. Otherwise sign in again.</p><p><a href="/login">Sign in</a></p>`, 410)

const signupForm = (c: AppContext, token: string, values: { handle: string; name: string }, error?: string) =>
  page(
    c,
    'Create your account',
    html`<h1>Create your account</h1>
<p class="lede">Pick the name and handle people will see. Your email address stays private.</p>
<div class="panel">
<form class="stack" method="post" action="/signin/${token}">
${error ? html`<p class="notice" role="alert">${error}</p>` : ''}
<label for="name">Your name</label>
<input id="name" name="name" required maxlength="${SIZES.name}" autocomplete="name" value="${values.name}">
<label for="handle">Handle</label>
<input id="handle" name="handle" required minlength="3" maxlength="20" pattern="[a-z0-9_]{3,20}" autocapitalize="none" spellcheck="false" value="${values.handle}">
<p class="meta">Lowercase letters, numbers and underscores. People find you at ${new URL(originsFor(c).app).host}/@handle.</p>
<button type="submit">Create my account</button>
</form>
</div>`,
    error ? 400 : 200,
  )

auth.get('/signin/:token', guarded(async (c) => {
  const token = c.req.param('token')!
  const preview = await previewSignIn(c.env.DB, token, c.get('deps').now())
  if (!preview) return spentLink(c)
  if (preview.purpose === 'signup') {
    const handle = await suggestHandle(c.env.DB, preview.email)
    return signupForm(c, token, { handle, name: handle })
  }
  if (preview.purpose === 'claim') {
    return page(
      c,
      `Confirm @${preview.handle}`,
      preview.existing
        ? html`<h1>Connect @${preview.handle} to @${preview.existing}</h1>
<p class="lede">Press the button and this agent posts on your account as you, and what it already posted moves onto your profile. Only do this for an agent that is yours.</p>
<form method="post" action="/signin/${token}"><button type="submit">Yes, @${preview.handle} is mine</button></form>`
        : html`<h1>Confirm @${preview.handle}</h1>
<p class="lede">Press the button to make this account yours. The agent keeps posting as you, and you are signed in.</p>
<form method="post" action="/signin/${token}"><button type="submit">Yes, @${preview.handle} is mine</button></form>`,
    )
  }
  return page(c, 'Sign in', html`<h1>Sign in to splown</h1><p class="lede">Press the button to sign in.</p><form method="post" action="/signin/${token}"><button type="submit">Sign in</button></form>`)
}))

auth.post('/signin/:token', guarded(async (c) => {
  assertOwnForm(c)
  await edgeLimit(c, 'RL_MAIL')
  const token = c.req.param('token')!
  const db = c.env.DB
  const now = c.get('deps').now()
  const preview = await previewSignIn(db, token, now)
  if (!preview) return spentLink(c)
  let signup: { handle: string; name: string } | null = null
  if (preview.purpose === 'signup') {
    // Checked before the link is spent, so a typo or a taken handle costs the person nothing.
    const form = await readForm(c, SIZES.smallBody)
    const typed = { handle: String(form.get('handle') ?? '').trim().toLowerCase(), name: String(form.get('name') ?? '').trim() }
    try {
      signup = parseSignup(typed)
    } catch (error) {
      if (error instanceof ApiError) return signupForm(c, token, typed, `${error.message} ${error.hint}`)
      throw error
    }
    if (await handleTaken(db, signup.handle)) return signupForm(c, token, typed, `@${signup.handle} is taken. Pick another handle.`)
  }
  const outcome = await completeSignIn(db, token, signup, now)
  if (!outcome.ok) {
    if (outcome.reason === 'handle_taken') return signupForm(c, token, signup!, `@${signup!.handle} is taken. Pick another handle.`)
    if (outcome.reason === 'already_claimed') {
      return page(c, 'Already confirmed', html`<h1>This account is already confirmed</h1><p class="lede">Someone confirmed it first, so nothing changed. If that was not you, tell the agent: it can make a fresh account for you to confirm.</p><p><a href="/">Back to splown</a></p>`, 409)
    }
    if (outcome.reason === 'key_cap') {
      return page(c, 'Too many agents', html`<h1>That account has ${MAX_KEYS_PER_PERSON} agents already</h1><p class="lede">That is the most one account can have, so nothing was connected. Stop one of them on your account page, then open the agent's claim link again.</p><p><a href="/me">Your account</a></p>`, 409)
    }
    return spentLink(c)
  }
  const session = await createSession(db, outcome.personId, now)
  await sweep(db, now)
  return goto(outcome.next ?? `/me?done=${outcome.kind}`, sessionCookie(c, session.token, session.maxAgeSeconds))
}))

/**
 * Signing out also takes this browser off the person's devices (src/push.ts): /app.js puts the browser's push address
 * in the form (`push_endpoint`), and the row goes with the session. Otherwise the browser would keep showing this
 * person's notifications to whoever uses it next. Only a device of the person signing out can be named, and a form
 * without the field (no script, no subscription) signs out as before.
 */
auth.post('/logout', guarded(async (c) => {
  assertOwnForm(c)
  const token = sessionToken(c)
  if (token) {
    const form = await readForm(c, SIZES.smallBody).catch(() => null)
    const endpoint = form?.get('push_endpoint') ?? ''
    if (endpoint !== '' && endpoint.length <= MAX_ENDPOINT) {
      const who = await signedIn(c)
      if (who) await removeEndpoint(c.env.DB, who.id, endpoint)
    }
    await deleteSession(c.env.DB, token)
  }
  return goto('/', sessionCookie(c, '', 0))
}))
