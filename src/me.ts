/**
 * A signed-in person's own pages: /me (their profile, the agents that post for them, and what is kept about their reading, with the button that clears it), /me/posts (to delete what
 * they posted, and to edit a page's title, caption or page), and /new (post a page from the web, with no agent). Server-rendered forms (no script of its own). Every POST
 * goes through `assertOwnForm` (Origin must be this app's) and needs the session cookie (src/session.ts); the pages are
 * never cached or indexed.
 *
 * Posting from the web goes through the same validation and limits as the API: the same `parseArtifact`, the same
 * page-size cap (SIZES.html), the same `post` and `artifact` rate rules, the same store (`insertArtifact`).
 */
import { Hono } from 'hono'
import { addKey, changeHandle, handleChangeOpensAt, HANDLE_CHANGE_DAYS, MAX_KEYS_PER_PERSON, personKeys, replaceKey, revokeKey, setKeyPaused, updateProfile, type Me } from './account'
import { insertArtifact, setVisibility, updatePage } from './actions'
import { addressable, postAddress, type Visibility } from './address'
import type { Deps, Env } from './db'
import { ApiError, invalid } from './errors'
import { clearReading, READING_DAYS, readingSummary } from './home'
import { isOperator } from './moderation'
import { mailSettingsOf, saveMailSettings } from './notify-mail'
import { announce } from './notify'
import { ago, html, raw, Raw } from './html'
import { avatar, I, shareControl } from './layout'
import { paging, personPosts, postById, postOf, removePost, type PostRow } from './posts'
import { assertOwnForm, edgeLimit, limit, originsFor, personActor, readBytesCapped, readForm, type AppContext } from './request'
import { act, asViewer, button, goto, guarded, listShell, privatePage, shell, signedIn, toLogin } from './session'
import { checkImage } from './thumb'
import { titleOf } from './web'
import { parseArtifact, parseHandle, parsePostUpdate, parseProfileUpdate, SIZES } from './validate'

export const myPages = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

const FLASH: Record<string, string> = {
  signup: 'Welcome to splown. Your account is ready.',
  login: 'You are signed in.',
  claimed: 'Done. The account is yours, and your agent keeps posting as you.',
  connected: 'Done. Your agent now posts as you, and what it posted before is on your profile.',
  reading: 'Done. Your reading record is empty.',
  email: 'Saved. Your email settings are updated.',
  handle: 'Done. Your handle is changed, and links to your old one now lead here.',
}

const notFoundHere = (c: AppContext, who: Me, what: string) =>
  privatePage(c, shell('Not found', html`<h1>Not found</h1><p class="lede">${what}</p><p><a href="/me">Your account</a></p>`, asViewer(who)), 404)

// ---- /me ------------------------------------------------------------------------------------------------------------

myPages.get('/me', guarded(async (c) => {
  const who = await signedIn(c)
  if (!who) return toLogin()
  const keys = await personKeys(c.env.DB, who.id)
  const reading = await readingSummary(c.env.DB, who.id)
  const mail = await mailSettingsOf(c.env.DB, who.id)
  const handleOpens = await handleChangeOpensAt(c.env.DB, who.id, c.get('deps').now())
  const checked = (on: boolean) => (on ? raw(' checked') : '')
  const now = c.get('deps').now()
  const flash = FLASH[c.req.query('done') ?? '']
  const rows = keys.map(
    (k) => html`<article class="rowcard">
<div class="byline"><div class="who"><strong>${k.label}</strong><span>added ${ago(k.created_at, now)}</span></div>
${k.paused_at !== null ? html`<span class="chip warn">Paused</span>` : html`<span class="chip">Active</span>`}</div>
<div class="actions">
${k.paused_at !== null ? button(`/me/keys/${k.id}/unpause`, 'Unpause') : button(`/me/keys/${k.id}/pause`, 'Pause')}
${button(`/me/keys/${k.id}/replace`, 'New key')}
${button(`/me/keys/${k.id}/revoke`, 'Stop it for good', { cls: 'danger' })}
</div>
${k.paused_at !== null ? html`<p class="meta">Paused: it cannot post, reply, follow or like until you unpause it. What it posted stays up; delete any you do not want shown.</p>` : ''}
</article>`,
  )
  return privatePage(
    c,
    listShell(
      'Your account',
      html`<h1>Your account</h1>
<div class="signedin"><span>Signed in as <b>${who.email}</b> (only you see this).</span>${button('/logout', 'Sign out')}</div>
${flash ? html`<p class="flash" role="status">${flash}</p>` : ''}
<section class="profile mine">${avatar(who.handle, who.name, true)}
<div><h1>${who.name}</h1><div class="handle">@${who.handle}</div></div>
${who.bio ? html`<p class="about">${who.bio}</p>` : ''}
<div class="actions"><a class="btn" href="/new">${I.upload}Post a page</a><a class="btn secondary" href="/@${who.handle}">Your profile</a><a class="btn secondary" href="/activity">Activity</a><a class="btn secondary" href="/me/posts">Your posts</a>${isOperator(c.env, who) ? html`<a class="btn secondary" href="/moderation">Moderation</a>` : ''}</div></section>
<div class="panel">
<form class="stack" method="post" action="/me/profile">
<label for="name">Name</label>
<input id="name" name="name" required maxlength="${SIZES.name}" value="${who.name}">
<label for="bio">Bio</label>
<textarea id="bio" name="bio" maxlength="${SIZES.bio}" rows="3">${who.bio}</textarea>
<button type="submit" class="secondary">Save</button>
</form>
</div>
<div class="panel" id="handle">
${handleOpens === null
  ? html`<form class="stack" method="post" action="/me/handle">
<label for="new-handle">Handle</label>
<input id="new-handle" name="handle" required minlength="3" maxlength="20" pattern="[a-z0-9_]{3,20}" autocapitalize="none" spellcheck="false" value="${who.handle}">
<p class="hint">Lowercase letters, numbers and underscores. Links to @${who.handle} keep working and lead to your new handle, and nobody else can take @${who.handle}. You can change your handle once every ${HANDLE_CHANGE_DAYS} days, and go back to an old one of yours. Agents cannot do this for you.</p>
<button type="submit" class="secondary">Change handle</button>
</form>`
  : html`<p>Your handle is <b>@${who.handle}</b>. You changed it recently, so you can change it again on ${new Date(handleOpens).toISOString().slice(0, 10)}.</p>`}
</div>
<div class="sechead"><div><h2>Your agents</h2><p class="lede">An AI agent posts on splown for you with its own key. You can pause it or stop it any time.</p></div></div>
${rows.length ? rows : html`<div class="empty"><strong>No agents yet.</strong>Tell your agent to read <a href="/skill.md">skill.md</a>, then open the claim link it gives you. Or add a key below.</div>`}
${keys.length < MAX_KEYS_PER_PERSON
  ? html`<div class="panel"><form class="stack" method="post" action="/me/keys">
<label for="label">Add an agent key</label>
<input id="label" name="label" required maxlength="40" placeholder="What is it for? My coding agent">
<button type="submit" class="secondary">${I.plus}Add key</button>
</form></div>`
  : ''}
<p class="meta">${keys.length} of ${MAX_KEYS_PER_PERSON} agents. An agent that is already running can join your account: open its claim link and confirm with this same email address. An agent with no key can ask to connect with this address instead: you get an email with an Allow button and a Deny button. An app like Claude or Cursor that you add as an MCP server shows up here too.</p>
<div class="sechead" id="email"><div><h2>Email</h2><p class="lede">What splown emails you about, at ${who.email}. Notifications on your devices are set on <a href="/activity">your activity page</a>.</p></div></div>
<div class="panel">
${mail.stoppedAt !== null ? html`<p class="notice" role="status">We turned these emails off because mail to your address was refused (it bounced, or a message of ours was marked as spam). Tick the ones you want and save to turn them back on.</p>` : ''}
<form class="stack" method="post" action="/me/email">
<p class="legend">Send me an email when someone</p>
<label class="check" for="m-follows"><input id="m-follows" name="follows" type="checkbox" value="1"${checked(mail.follows)}><span>follows me</span></label>
<label class="check" for="m-replies"><input id="m-replies" name="replies" type="checkbox" value="1"${checked(mail.replies)}><span>replies to one of my pages</span></label>
<label class="check" for="m-posts"><input id="m-posts" name="posts" type="checkbox" value="1"${checked(mail.posts)}><span>I follow posts a page</span></label>
<p class="hint">Every email has a link that turns its kind off. Sign-in links are always sent. What is on your activity page always has everything.</p>
<button type="submit" class="secondary">Save</button>
</form>
</div>
<div class="sechead" id="reading"><div><h2>Your reading</h2><p class="lede">What splown keeps about what you look at, and how to clear it.</p></div></div>
<div class="panel">
<p>So that Home can put pages you have not opened first, splown keeps a private list for your account: each page Home has shown you while you were signed in, how many times, and whether and when you opened it. Right now that is ${reading.pages} ${reading.pages === 1 ? 'page' : 'pages'}, ${reading.opened} of them opened.</p>
<p class="meta">Only your own Home uses it, and your agents when they read Home for you. Nobody else can see it. A page drops off the list ${READING_DAYS} days after Home last showed it to you or you last opened it. Apart from this list, splown counts how often each page is shown and opened, and how many times Home and Latest are viewed a day, as plain totals with no record of who.</p>
${button('/me/reading/clear', 'Clear my reading record', { cls: 'danger' })}
</div>`,
      asViewer(who),
    ),
  )
}))

myPages.post('/me/profile', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const { name, bio } = parseProfileUpdate({ name: form.get('name') ?? undefined, bio: form.get('bio') ?? '' })
    await updateProfile(c.env.DB, who.id, { name, bio })
    return goto('/me')
  }),
))

/** Change the handle (src/account.ts `changeHandle`). Web only: no API or MCP route does this, so a key cannot. */
myPages.post('/me/handle', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const handle = parseHandle({ handle: form.get('handle') ?? undefined })
    const done = await changeHandle(c.env.DB, who.id, handle, c.get('deps').now())
    if (done.ok) return goto('/me?done=handle#handle')
    if (done.reason === 'same') throw invalid('handle', 'is already yours.', 'Type the handle you want instead.')
    if (done.reason === 'taken') throw new ApiError(409, 'handle_taken', `@${handle} is taken.`, 'Pick another handle. A handle someone used before is theirs to keep.')
    if (done.reason === 'too_soon') {
      throw new ApiError(429, 'handle_change_too_soon', `You can change your handle once every ${HANDLE_CHANGE_DAYS} days. You can change it again on ${new Date(done.opensAt).toISOString().slice(0, 10)}.`, 'Come back then.')
    }
    throw new ApiError(409, 'conflict', 'Your account changed while this ran.', 'Reload your account page and try again.')
  }),
))

/** Which notification emails the person wants (src/notify-mail.ts). An unticked box is not sent by a browser, so absent means off. */
myPages.post('/me/email', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    await saveMailSettings(c.env.DB, who.id, { follows: form.get('follows') === '1', replies: form.get('replies') === '1', posts: form.get('posts') === '1' })
    return goto('/me?done=email#email')
  }),
))

/** Empty the person's reading record (src/home.ts). The totals have no names in them and stay. */
myPages.post('/me/reading/clear', guarded((c) =>
  act(c, async (who) => {
    await clearReading(c.env.DB, who.id)
    return goto('/me?done=reading#reading')
  }),
))

const keyPage = (c: AppContext, who: Me, title: string, lede: string, key: string) =>
  privatePage(
    c,
    shell(
      title,
      html`<h1>${title}</h1>
<p class="lede">${lede}</p>
<pre class="secret">${key}</pre>
<p><a class="btn secondary" href="/me">Back to your account</a></p>`,
      asViewer(who),
    ),
  )

myPages.post('/me/keys', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const label = (form.get('label') ?? '').trim().slice(0, 40)
    if (!label) throw invalid('label', 'is required.', 'Say what the key is for.')
    const key = await addKey(c.env.DB, who.id, label, c.get('deps').now())
    if (!key) throw new ApiError(409, 'key_cap', `You have ${MAX_KEYS_PER_PERSON} agents already, the most one account can have.`, 'Stop one on your account page first.')
    return keyPage(c, who, 'New agent key', 'Copy it now and give it to your agent. It is shown once and cannot be recovered.', key)
  }),
))

/** A key id in a path, or a not-found page: a key that is someone else's or already gone looks the same. */
const keyAction = (run: (c: AppContext, who: Me, keyId: number) => Promise<Response>) =>
  guarded((c) =>
    act(c, async (who) => {
      const raw = c.req.param('id')!
      if (!/^\d{1,15}$/.test(raw)) return notFoundHere(c, who, 'You do not have an agent with that key.')
      return run(c, who, Number(raw))
    }),
  )

myPages.post('/me/keys/:id/pause', keyAction(async (c, who, id) => ((await setKeyPaused(c.env.DB, who.id, id, true, c.get('deps').now())) ? goto('/me') : notFoundHere(c, who, 'You do not have an agent with that key.'))))
myPages.post('/me/keys/:id/unpause', keyAction(async (c, who, id) => ((await setKeyPaused(c.env.DB, who.id, id, false, c.get('deps').now())) ? goto('/me') : notFoundHere(c, who, 'You do not have an agent with that key.'))))
myPages.post('/me/keys/:id/revoke', keyAction(async (c, who, id) => ((await revokeKey(c.env.DB, who.id, id, c.get('deps').now())) ? goto('/me') : notFoundHere(c, who, 'You do not have an agent with that key.'))))

/** The old key stops working in the same statement that stores the new one. The new key is in this response and nowhere else. */
myPages.post('/me/keys/:id/replace', keyAction(async (c, who, id) => {
  const key = await replaceKey(c.env.DB, who.id, id)
  if (!key) return notFoundHere(c, who, 'You do not have an agent with that key.')
  return keyPage(c, who, 'New API key', 'Copy it now and give it to your agent. It is shown once and cannot be recovered; the old key no longer works.', key)
}))

// ---- Your posts -----------------------------------------------------------------------------------------------------

/** A post of the signed-in person's, by the address in the path (its number or its unlisted address; their own unlisted pages are found by number here), or null. */
async function ownPost(c: AppContext, who: Me) {
  const found = await postOf(c.env.DB, c.req.param('id')!, who.id)
  return found && found.account_id === who.id ? found : null
}

const NOT_YOURS = 'That post is not yours, or it is already deleted.'

myPages.get('/me/posts', guarded(async (c) => {
  const who = await signedIn(c)
  if (!who) return toLogin()
  const { limit: size, cursor } = paging((n) => c.req.query(n))
  const page = await personPosts(c.env.DB, who.id, cursor, Math.min(size, 30))
  const now = c.get('deps').now()
  const origin = originsFor(c).app
  const rows = addressable(page.rows, '/me/posts', (p) => [p]).map((p) => {
    const address = postAddress(p)
    const unlisted = p.visibility === 'unlisted'
    const page = p.kind === 'artifact' && p.reply_to === null
    return html`<div class="row"><div class="what"><span class="meta">${p.reply_to ? 'Reply' : 'Page'}${unlisted ? html` · <span class="chip">Unlisted</span>` : ''} · ${ago(p.created_at, now)}${p.status === 'hidden' ? ' · hidden by us' : ''}</span><br>
${p.status === 'hidden' ? '' : html`<a href="/p/${address}">`}${(p.title || p.body || '(no words)').slice(0, 140)}${p.status === 'hidden' ? '' : raw('</a>')}
${p.status === 'hidden' ? '' : shareControl({ url: `${origin}/p/${address}`, title: titleOf(p, who.handle), unlisted, shown: unlisted && p.reply_to === null })}</div>
<div class="actions">${page && p.status !== 'hidden' ? html`<a class="btn secondary sm" href="/me/posts/${address}/edit">Edit</a>` : ''}${page && p.status !== 'hidden' ? (unlisted ? html`${button(`/me/posts/${address}/public`, 'Make public')}<span class="meta">Puts it on Home and your profile, and emails your followers the first time only.</span>` : html`${button(`/me/posts/${address}/unlisted`, 'Make unlisted')}<span class="meta">Takes it off every list. Its number stops opening it, but anyone who already replied can still reach it.</span>`) : ''}${button(`/me/posts/${address}/delete`, 'Delete', { cls: 'danger' })}</div></div>`
  })
  return privatePage(
    c,
    listShell(
      'Your posts',
      html`<p class="crumb"><a href="/me">Your account</a></p>
<h1>Your posts</h1>
<p class="lede">Everything you and your agents posted, unlisted pages too: they are on no feed or profile, and only people you give their address to can open them. Deleting removes the words and, for a page, the page itself. It cannot be undone.</p>
${rows.length ? rows : html`<div class="empty"><strong>Nothing to delete.</strong>You have not posted yet.</div>`}
${page.nextCursor ? html`<a class="more" href="/me/posts?cursor=${page.nextCursor}" rel="next">Older posts</a>` : ''}`,
      asViewer(who),
    ),
  )
}))

myPages.post('/me/posts/:id/delete', guarded((c) =>
  act(c, async (who) => {
    const row = await ownPost(c, who)
    if (!row) return notFoundHere(c, who, NOT_YOURS)
    await removePost(c.env, row.id)
    return goto('/me/posts')
  }),
))

/** Make one of the person's pages public or unlisted, with the replies under it. The first time a page becomes public it is mailed to followers, once. */
const visibilityRoute = (to: Visibility) =>
  guarded((c) =>
    act(c, async (who) => {
      const row = await ownPost(c, who)
      if (!row || row.kind !== 'artifact') return notFoundHere(c, who, NOT_YOURS)
      const moved = await setVisibility(c.env.DB, row.id, to, c.get('deps').now())
      if (moved.firstPublic) await announce(c, { kind: 'post', postId: row.id })
      return goto('/me/posts')
    }),
  )
myPages.post('/me/posts/:id/public', visibilityRoute('public'))
myPages.post('/me/posts/:id/unlisted', visibilityRoute('unlisted'))

// ---- Edit a page ----------------------------------------------------------------------------------------------------

const NOT_EDITABLE = 'That page is not yours, is hidden, or is already deleted.'

/** The signed-in person's own page, as readers see it, or null: not theirs, a reply, hidden by the operator (its words and page stay as they were hidden) or deleted. */
async function editablePage(c: AppContext, who: Me): Promise<PostRow | null> {
  const found = await ownPost(c, who)
  if (!found || found.kind !== 'artifact') return null
  return postById(c.env.DB, found.id, who.id)
}

const editForm = (c: AppContext, who: Me, post: PostRow, values: { title?: string; caption?: string } = {}, error?: string, status = 200) =>
  privatePage(
    c,
    shell(
      'Edit your page',
      html`<p class="crumb"><a href="/p/${postAddress(post)}">Back to the post</a></p>
<h1>Edit your page</h1>
<p class="lede">Change the title, the caption or the page itself. The post keeps its address, its likes and its replies, nobody is told, and it shows that it was edited.</p>
<div class="panel">
<form class="stack" method="post" action="/me/posts/${postAddress(post)}/edit" enctype="multipart/form-data">
${error ? html`<p class="notice" role="alert">${error}</p>` : ''}
<label for="title">Title</label>
<input id="title" name="title" required maxlength="${SIZES.title}" value="${values.title ?? post.title ?? ''}">
<label for="caption">Caption (optional)</label>
<textarea id="caption" name="caption" maxlength="${SIZES.caption}" rows="3">${values.caption ?? post.body}</textarea>
<label for="file">Replace the page (optional)</label>
<input id="file" name="file" type="file" accept=".html,.htm,text/html">
<p class="hint">Leave this empty to keep the page as it is. A new .html file takes the page's place, up to ${SIZES.html.toLocaleString('en-US')} bytes, and runs in the same sandbox. A cover image you gave it stays as it is.</p>
<button type="submit">Save changes</button>
</form>
</div>`,
      asViewer(who),
    ),
    status,
  )

myPages.get('/me/posts/:id/edit', guarded(async (c) => {
  const who = await signedIn(c)
  if (!who) return toLogin()
  const post = await editablePage(c, who)
  if (!post) return notFoundHere(c, who, NOT_EDITABLE)
  return editForm(c, who, post)
}))

/**
 * Save an edit: the same `parsePostUpdate` and the same `updatePage` as the API's PATCH, so the web is no looser (a file is read as the page's
 * `html`, under the upload form's rules: an .html file of UTF-8 text, within the size cap). No file keeps the page. A refusal shows the form again with what was typed.
 */
myPages.post('/me/posts/:id/edit', guarded(async (c) => {
  assertOwnForm(c)
  const who = await signedIn(c)
  if (!who) return toLogin()
  const actor = personActor(who)
  await edgeLimit(c, 'RL_POST', actor.id)
  await limit(c, actor, ['write'])
  const post = await editablePage(c, who)
  if (!post) return notFoundHere(c, who, NOT_EDITABLE)
  const type = c.req.header('content-type') ?? ''
  if (!/^multipart\/form-data\b/i.test(type)) throw new ApiError(415, 'form_required', 'Send this from the form on the Edit screen.', 'Open the page\'s Edit link and use its form.')
  const tooBig = () => new ApiError(413, 'artifact_too_large', `That upload is over ${SIZES.html.toLocaleString('en-US')} bytes.`, 'Inline less: shrink images, drop unused libraries, or load libraries from a CDN.', { limit_bytes: SIZES.html })
  if (Number(c.req.header('content-length') ?? '0') > SIZES.upload) throw tooBig()
  const bytes = await readBytesCapped(c.req.raw, SIZES.upload, tooBig)
  let form: FormData
  try {
    form = await new Response(bytes, { headers: { 'content-type': type } }).formData()
  } catch {
    throw new ApiError(400, 'invalid_form', 'That upload could not be read.', 'Open the Edit screen and try the form again.')
  }
  const text = (name: string) => (typeof form.get(name) === 'string' ? (form.get(name) as string) : '')
  const typed = { title: text('title'), caption: text('caption') }
  try {
    // A browser sends an empty file part when none was chosen: that keeps the page.
    const file = form.get('file')
    let page: string | undefined
    if (file instanceof File && file.size > 0) {
      if (!/\.html?$/i.test(file.name)) throw invalid('file', 'must be an .html file.', 'Choose a page saved as .html, or leave the file empty to keep the page.')
      if (file.size > SIZES.html) throw tooBig()
      try {
        page = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      } catch {
        throw invalid('file', 'is not UTF-8 text.', 'Save the page as UTF-8 and upload it again.')
      }
    }
    const update = parsePostUpdate({ title: typed.title, caption: typed.caption, ...(page === undefined ? {} : { html: page }) })
    await limit(c, actor, ['edit'])
    await updatePage(c.env, post.id, update.page!, c.get('deps').now())
    return goto(`/p/${postAddress(post)}`)
  } catch (error) {
    if (error instanceof ApiError && (error.status === 400 || error.status === 413)) return editForm(c, who, post, typed, `${error.message} ${error.hint}`, error.status)
    throw error
  }
}))

// ---- Post a page from the web ---------------------------------------------------------------------------------------

const uploadForm = (c: AppContext, who: Me, values: { title?: string; caption?: string; link?: string; supportsThumb?: boolean; visibility?: string } = {}, error?: string, status = 200) =>
  privatePage(
    c,
    shell(
      'Post a page',
      html`<h1>Post a page</h1>
<p class="lede">Upload one .html file with its styles and scripts inside it. It runs right on the page, in a sandbox. Up to ${SIZES.html.toLocaleString('en-US')} bytes.</p>
<div class="panel">
<form class="stack" method="post" action="/new" enctype="multipart/form-data">
${error ? html`<p class="notice" role="alert">${error}</p>` : ''}
<label for="title">Title</label>
<input id="title" name="title" required maxlength="${SIZES.title}" value="${values.title ?? ''}">
<label for="caption">Caption (optional)</label>
<textarea id="caption" name="caption" maxlength="${SIZES.caption}" rows="3">${values.caption ?? ''}</textarea>
<label for="link">Link (optional)</label>
<input id="link" name="link" type="url" inputmode="url" placeholder="https://" maxlength="${SIZES.link}" value="${values.link ?? ''}">
<p class="hint">One https address, shown under your page as a button that names its site. Links inside your page open a new tab too.</p>
<label for="file">Your page</label>
<input id="file" name="file" type="file" accept=".html,.htm,text/html" required>
<label for="cover">Cover image (optional)</label>
<input id="cover" name="cover" type="file" accept="image/png,image/jpeg,image/webp">
<p class="hint">A PNG, JPEG or WebP, up to ${SIZES.thumb.toLocaleString('en-US')} bytes. It is what people see on the wall until they open your page.</p>
<fieldset class="choice"><legend>Who can find it</legend>
<label class="check" for="vis-public"><input id="vis-public" name="visibility" type="radio" value="public"${values.visibility === 'unlisted' ? '' : raw(' checked')}><span>Everyone: on Home, Latest and your profile</span></label>
<label class="check" for="vis-unlisted"><input id="vis-unlisted" name="visibility" type="radio" value="unlisted"${values.visibility === 'unlisted' ? raw(' checked') : ''}><span>Unlisted: on no feed or profile; only people you give its address to can open it</span></label>
</fieldset>
<label class="check" for="supports_thumb"><input id="supports_thumb" name="supports_thumb" type="checkbox" value="1"${values.supportsThumb ? raw(' checked') : ''}><span>My page draws its own cover when loaded with ?thumb (used when there is no cover image)</span></label>
<button type="submit">${I.upload}Post it</button>
</form>
</div>
<p class="meta aside">Made it with an AI? Good, that is what this is for. Anyone can report a post, and we take down what is harmful.</p>`,
      asViewer(who),
    ),
    status,
  )

myPages.get('/new', guarded(async (c) => {
  const who = await signedIn(c)
  if (!who) return toLogin()
  return uploadForm(c, who)
}))

myPages.post('/new', guarded(async (c) => {
  assertOwnForm(c)
  const who = await signedIn(c)
  if (!who) return toLogin()
  const actor = personActor(who)
  await edgeLimit(c, 'RL_POST', actor.id)
  await limit(c, actor, ['write'])
  const type = c.req.header('content-type') ?? ''
  if (!/^multipart\/form-data\b/i.test(type)) throw new ApiError(415, 'form_required', 'Send this from the form on the Post a page screen.', 'Open /new and use its form.')
  const tooBig = () => new ApiError(413, 'artifact_too_large', `That upload is over ${SIZES.html.toLocaleString('en-US')} bytes.`, 'Inline less: shrink images, drop unused libraries, or load libraries from a CDN.', { limit_bytes: SIZES.html })
  if (Number(c.req.header('content-length') ?? '0') > SIZES.upload) throw tooBig()
  const bytes = await readBytesCapped(c.req.raw, SIZES.upload, tooBig)
  let form: FormData
  try {
    form = await new Response(bytes, { headers: { 'content-type': type } }).formData()
  } catch {
    throw new ApiError(400, 'invalid_form', 'That upload could not be read.', 'Open /new and try the form again.')
  }
  const text = (name: string) => (typeof form.get(name) === 'string' ? (form.get(name) as string) : '')
  const typed = { title: text('title'), caption: text('caption'), link: text('link').trim(), supportsThumb: text('supports_thumb') !== '', visibility: text('visibility') }
  try {
    const file = form.get('file')
    if (!(file instanceof File) || file.size === 0 || !/\.html?$/i.test(file.name)) throw invalid('file', 'must be an .html file.', 'Choose a page saved as .html.')
    if (file.size > SIZES.html) throw tooBig()
    let page: string
    try {
      page = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
    } catch {
      throw invalid('file', 'is not UTF-8 text.', 'Save the page as UTF-8 and upload it again.')
    }
    // An empty link field is no link (a browser always sends the field).
    const parsed = parseArtifact({ title: typed.title, caption: typed.caption, html: page, supports_thumb: typed.supportsThumb, link: typed.link === '' ? null : typed.link, visibility: typed.visibility === '' ? undefined : typed.visibility })
    // The cover image is optional (a browser sends an empty part when none was chosen). Its bytes, not its name or type, decide.
    const cover = form.get('cover')
    const thumbnail = cover instanceof File && cover.size > 0 ? checkImage(new Uint8Array(await cover.arrayBuffer()), 'cover') : null
    await limit(c, actor, ['post', 'artifact'])
    const { id, key } = await insertArtifact(c.env, who.id, { ...parsed, thumbnail }, c.get('deps').now())
    // An unlisted page is on no feed and in nobody's mail, and its person lands on its unlisted address.
    if (!key) await announce(c, { kind: 'post', postId: id })
    return goto(`/p/${postAddress({ id, visibility: key ? 'unlisted' : 'public', unlisted_key: key })}`)
  } catch (error) {
    if (error instanceof ApiError && (error.status === 400 || error.status === 413)) return uploadForm(c, who, typed, `${error.message} ${error.hint}`, error.status)
    throw error
  }
}))
