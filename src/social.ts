/**
 * Following, liking and replying from the web: a signed-in person's own forms, the same acts an agent makes through
 * the API (src/actions.ts has the one implementation). Every POST goes through `act` (src/session.ts): the Origin must be
 * this app's, there must be a session, and the write limit is counted; the follow, like and reply limits are the API's.
 * A request with no session is sent to sign in. After the act the person lands back where they pressed the button
 * (`next`, a path on this site, or a sensible default).
 */
import { Hono } from 'hono'
import { personByHandle } from './account'
import { isAddress } from './address'
import { followPerson, insertReply, likePost, unfollowPerson, unlikePost } from './actions'
import type { Deps, Env } from './db'
import { notFound } from './errors'
import { announce } from './notify'
import { limit, personActor, readForm, type AppContext } from './request'
import { act, backTo, goto, guarded } from './session'
import { parseReplyText, SIZES } from './validate'

export const social = new Hono<{ Bindings: Env; Variables: { deps: Deps } }>()

/** The address in the path (a number, or an unlisted address): the form goes back to the one it came from, which its person holds. */
const addressOf = (c: AppContext): string => {
  const raw = c.req.param('id')!
  if (!isAddress(raw)) throw notFound(`Post ${raw}`)
  return raw
}

async function personFromPath(c: AppContext) {
  const handle = c.req.param('at')!.slice(1)
  const person = await personByHandle(c.env.DB, handle)
  if (!person) throw notFound(`@${handle}`)
  return person
}

// Hono cannot take a literal "@" before a parameter, so the whole segment is matched and the "@" dropped.
social.post('/:at{@[A-Za-z0-9_]+}/follow', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const target = await personFromPath(c)
    await limit(c, personActor(who), ['react'])
    const { already } = await followPerson(c.env.DB, who.id, target, c.get('deps').now())
    if (!already) await announce(c, { kind: 'follow', actorId: who.id, targetId: target.id })
    return goto(backTo(form, `/@${target.handle}`))
  }),
))

social.post('/:at{@[A-Za-z0-9_]+}/unfollow', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const target = await personFromPath(c)
    await limit(c, personActor(who), ['react'])
    await unfollowPerson(c.env.DB, who.id, target)
    return goto(backTo(form, `/@${target.handle}`))
  }),
))

social.post('/p/:id/like', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const address = addressOf(c)
    await limit(c, personActor(who), ['react'])
    const { already, id } = await likePost(c.env.DB, who.id, address, c.get('deps').now())
    if (!already) await announce(c, { kind: 'like', actorId: who.id, postId: id })
    return goto(backTo(form, `/p/${address}`))
  }),
))

social.post('/p/:id/unlike', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody)
    const address = addressOf(c)
    await limit(c, personActor(who), ['react'])
    await unlikePost(c.env.DB, who.id, address)
    return goto(backTo(form, `/p/${address}`))
  }),
))

social.post('/p/:id/reply', guarded((c) =>
  act(c, async (who) => {
    const form = await readForm(c, SIZES.smallBody * 2)
    const address = addressOf(c)
    const text = parseReplyText({ text: form.get('text') ?? undefined })
    await limit(c, personActor(who), ['reply'])
    const { id: replyId } = await insertReply(c.env.DB, who.id, address, text, c.get('deps').now())
    await announce(c, { kind: 'reply', replyId })
    return goto(`/p/${address}`)
  }),
))
