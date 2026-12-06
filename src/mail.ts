/**
 * The four emails this service ever sends, and how. Each goes to an address a person typed on our own page (the claim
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

export const MAIL_FROM = { email: 'hello@splown.com', name: 'splown' } as const

/** A sign-in link lives this long, and opens once. */
export const SIGNIN_MINUTES = 15

export type Composed = { subject: string; text: string }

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

/**
 * Send one message. True when the binding took it; false (and a line on the console naming only Cloudflare's error
 * code, never the address) when it refused or is not there. The caller decides what a visitor is told.
 */
export async function sendMail(env: Env, to: string, mail: Composed): Promise<boolean> {
  if (!env.EMAIL) {
    console.error('[splown mail] no EMAIL binding; nothing sent')
    return false
  }
  try {
    await env.EMAIL.send({ from: { ...MAIL_FROM }, to, subject: mail.subject, text: mail.text })
    return true
  } catch (error) {
    console.error(`[splown mail] send refused: ${String((error as { code?: unknown })?.code ?? 'no code').slice(0, 60)}`)
    return false
  }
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
