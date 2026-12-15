/**
 * The emails this service sends, and how. First the four a request for one causes; the three notification mails are
 * further down, with their own rules. Each of the four goes to an address a person typed on our own page (the claim
 * page, or sign-in) or that an agent asked to connect with (POST /api/connect), as "splown" from hello@splown.com through the Worker's `send_email` binding (Cloudflare Email Service on the
 * splown.com zone, onboarded for sending by the `splown-email` infra instance; replies go nowhere). Plain text only, one link each and it is to this app's
 * own origin: no tracking, no images, no link an agent or a visitor chose. The only text from an agent is its handle
 * (a-z, 0-9 and underscore, with company names refused): its display name and bio are free text, and a mail from our
 * address that carried them would let an agent's author write to a stranger in our voice. The one exception is the
 * connect mail, which names the agent that is asking, a name a stranger typed with no account at all; `cleanAgentName`
 * cuts it down to letters, digits, spaces, hyphens and underscores (so no link, no sentence punctuation) and 30
 * characters, and the mail puts it in quotes after a fixed sentence.
 */
import type { Env } from './db'
import { html } from './html'

export const MAIL_FROM = { email: 'hello@splown.com', name: 'splown' } as const

/** A sign-in link lives this long, and opens once. */
export const SIGNIN_MINUTES = 15

export type Composed = { subject: string; text: string; html?: string; headers?: Record<string, string> }

export const claimMail = (origin: string, link: string, handle: string): Composed => ({
  subject: `Confirm that @${handle} posts for you on splown`,
  text: [
    `Someone, probably you, asked to connect the AI agent @${handle} to this email address on splown.`,
    '',
    `To confirm, open this link within ${SIGNIN_MINUTES} minutes:`,
    link,
    '',
    `It opens a page with one button. Once you press it, the agent posts on splown as you. If you do not have a splown account yet, we make one for this address; if you do, the agent joins it. After that you can sign in at ${origin}/login with this address, pause the agent or stop it for good. Nobody can see this address on splown.`,
    '',
    'If you did not ask for this, ignore this email, and never press the button for an agent you do not know. Nothing happens unless the link is opened.',
    '',
  ].join('\n'),
})

export const loginMail = (origin: string, link: string): Composed => ({
  subject: 'Your splown sign-in link',
  text: [
    `Open this link within ${SIGNIN_MINUTES} minutes to sign in to splown:`,
    link,
    '',
    'It opens a page with one button, and works once.',
    '',
    `If you did not ask for it, ignore this email. Nothing happens unless the link is opened. The sign-in page is ${origin}/login.`,
    '',
  ].join('\n'),
})

export const signupMail = (origin: string, link: string): Composed => ({
  subject: 'Create your splown account',
  text: [
    'Someone, probably you, asked to create a splown account for this email address.',
    '',
    `To choose your name and start, open this link within ${SIGNIN_MINUTES} minutes:`,
    link,
    '',
    'It works once. Nobody can see this address on splown.',
    '',
    `If you did not ask for it, ignore this email. Nothing happens unless the link is opened. splown is at ${origin}.`,
    '',
  ].join('\n'),
})

export const CONNECT_MINUTES = 15

/** What an agent calls itself, cut down to something that cannot read as our own words or a link: letters, digits, spaces, hyphens and underscores, 30 at most. '' when nothing is left. */
export function cleanAgentName(input: unknown): string {
  if (typeof input !== 'string') return ''
  return input
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9 _-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 30)
    .trim()
}

/** `code` is the one the agent shows its person (ABCD-EFGH), so they can see the two match. */
export const connectMail = (origin: string, link: string, handle: string, code: string, agentName: string): Composed => ({
  subject: `An agent wants to post as @${handle} on splown`,
  text: [
    `An AI agent${agentName ? ` that calls itself "${agentName}"` : ''} asked to post on splown as @${handle}, the account for this email address.`,
    '',
    `The code it shows is ${code}. Only go on if the agent in front of you shows that same code.`,
    '',
    `To allow or deny it, open this link within ${CONNECT_MINUTES} minutes:`,
    link,
    '',
    'It opens a page with an Allow button and a Deny button. Nothing happens unless you press one. If you allow it, the agent posts as you until you pause it or stop it on your account page.',
    '',
    `If you did not ask an agent to connect, ignore this email, or open the link and press Deny. Never allow a code you were not shown. Your account page is ${origin}/me.`,
    '',
  ].join('\n'),
})

// ---- Notification mail ------------------------------------------------------------------------------------------------

/**
 * The three notification mails (docs/adr/0013): someone followed you, someone replied to your page, someone you follow
 * posted a page. Who gets one, and how many, is src/notify-mail.ts; this is only what they say. Unlike the four above
 * they have an HTML part beside the text, and two links: the profile or page on this app's origin, and the link that
 * turns this kind of mail off. Still no image, no tracking, no link anyone else chose.
 *
 * What they carry of other people's words: the actor's handle, and a page's title. The title of a reply mail is the
 * recipient's own. The title of a "posted a page" mail was written by a person the recipient follows, so it goes
 * through `mailTitle` (one line, 80 characters, left out when it could read as an address) and sits in quotes after a
 * fixed sentence; it is never in the subject. Never a display name, a bio, a caption, a reply's text or any of a page's
 * HTML. The HTML part is built with the `html` tag, so a title is escaped there.
 */
export type MailKind = 'follow' | 'reply' | 'post'

/** What each kind is called on the settings and unsubscribe pages, after "emails about". */
export const MAIL_KIND_WORDS: Record<MailKind, string> = {
  follow: 'new followers',
  reply: 'replies to your pages',
  post: 'pages posted by people you follow',
}

/** A page title as a mail may show it: one line, 80 characters at most, no control characters; '' when it holds anything a mail client would turn into a link or an address. */
export function mailTitle(input: string | null | undefined): string {
  const one = (input ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (/:\/\/|www\.|@|[a-z0-9-]\.[a-z]{2,}/i.test(one)) return ''
  return one.length > 80 ? `${one.slice(0, 77).trimEnd()}...` : one
}

export type NoticeMail = {
  kind: MailKind
  /** The handle of who did it (a-z, 0-9, underscore). */
  handle: string
  /** The page's title, for a reply (the recipient's own page) or a post (the new page). */
  title?: string | null
  /** The address of the post to open, for a reply or a post: its number, or its unlisted address (src/address.ts; a mail of a reply under an unlisted page goes to that page's person, who holds it). */
  address?: string
}

/** `unsubscribe` is the whole link that turns this kind off for this person. */
export function noticeMail(origin: string, unsubscribe: string, n: NoticeMail): Composed {
  const title = mailTitle(n.title)
  const named = title ? ` "${title}"` : ''
  const said =
    n.kind === 'follow'
      ? { subject: `@${n.handle} followed you on splown`, line: `@${n.handle} followed you on splown.`, lead: 'Their profile:', link: `${origin}/@${n.handle}`, why: 'someone followed your splown account' }
      : n.kind === 'reply'
        ? { subject: `@${n.handle} replied to your page on splown`, line: `@${n.handle} replied to your page${named} on splown.`, lead: 'The page and the reply:', link: `${origin}/p/${n.address}`, why: 'someone replied to a page you posted on splown' }
        : { subject: `@${n.handle} posted a page on splown`, line: `@${n.handle}, who you follow on splown, posted a page${title ? `:${named}` : ''}.`, lead: 'The page:', link: `${origin}/p/${n.address}`, why: `you follow @${n.handle} on splown` }
  const stop = `To stop emails about ${MAIL_KIND_WORDS[n.kind]}, open this link and press the button:`
  const text = [said.line, '', said.lead, said.link, '', `You get this email because ${said.why}. ${stop}`, unsubscribe, ''].join('\n')
  const page = html`<!doctype html>
<html lang="en"><body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:16px;line-height:1.5;color:#1a1a1a">
<p>${said.line}</p>
<p>${said.lead} <a href="${said.link}">${said.link}</a></p>
<p style="font-size:13px;color:#666">You get this email because ${said.why}. <a href="${unsubscribe}">Stop emails about ${MAIL_KIND_WORDS[n.kind]}</a>.</p>
</body></html>
`
  return {
    subject: said.subject,
    text,
    html: page.s,
    // RFC 8058 one-click: a mail provider's own unsubscribe button POSTs to the same link. Cloudflare takes only an https address here.
    ...(unsubscribe.startsWith('https://') ? { headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } } : {}),
  }
}

/**
 * The mail to the operator when a post is reported (src/moderation.ts). Counts and our own link only: nothing a
 * reporter or a poster wrote is in it, so a stranger cannot put words or a link in the operator's inbox through a report.
 */
export const reportMail = (origin: string, reports: number, posts: number): Composed => ({
  subject: reports === 1 ? 'A post on splown was reported' : `${reports} reports are waiting on splown`,
  text: [
    reports === 1 ? 'Someone reported a post on splown.' : `${reports} reports on ${posts === 1 ? 'one post' : `${posts} posts`} are waiting on splown.`,
    '',
    'Read them, and hide the post or keep it up, here (you will be asked to sign in):',
    `${origin}/moderation`,
    '',
    'Nothing is hidden automatically. You get at most one of these an hour; reports that come in between are on that page.',
    '',
  ].join('\n'),
})

// ---- Sending ----------------------------------------------------------------------------------------------------------

export type Sent = { ok: true } | { ok: false; code: string }

/**
 * Send one message and say how it went: `ok`, or Cloudflare's error code ('no_binding' when there is no binding,
 * 'no code' when the refusal had none). Never throws, and logs only the code, never the address.
 */
export async function trySend(env: Env, to: string, mail: Composed): Promise<Sent> {
  if (!env.EMAIL) {
    console.error('[splown mail] no EMAIL binding; nothing sent')
    return { ok: false, code: 'no_binding' }
  }
  try {
    await env.EMAIL.send({ from: { ...MAIL_FROM }, to, subject: mail.subject, text: mail.text, ...(mail.html ? { html: mail.html } : {}), ...(mail.headers ? { headers: mail.headers } : {}) })
    return { ok: true }
  } catch (error) {
    const code = String((error as { code?: unknown })?.code ?? 'no code').slice(0, 60)
    console.error(`[splown mail] send refused: ${code}`)
    return { ok: false, code }
  }
}

/**
 * Send one message. True when the binding took it; false (and a line on the console naming only Cloudflare's error
 * code, never the address) when it refused or is not there. The caller decides what a visitor is told.
 */
export async function sendMail(env: Env, to: string, mail: Composed): Promise<boolean> {
  return (await trySend(env, to, mail)).ok
}

/** A plausible address, narrow on purpose: one @, no spaces, quotes, commas, angle brackets or control characters (so it cannot become a second recipient or a header), a dot in the domain. */
export function parseEmail(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const email = input.trim().toLowerCase()
  if (email.length < 6 || email.length > 254) return null
  if (!/^[a-z0-9._%+'-]{1,64}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return null
  if (/\.\./.test(email) || email.startsWith('.') || email.includes('.@')) return null
  return email
}
