// The push crypto against RFC 8291's worked example (section 5 and appendix A), to the byte, and the VAPID signature
// (RFC 8292) verified the way a push service verifies it. Same vectors packages/kid-net and the space's inbox test with.
import { describe, expect, test } from 'bun:test'
import { b64url, bytesOf } from '../src/base64url'
import { encryptPayload, generateVapidKey, parseVapidKey, RECORD_SIZE, VAPID_LIFETIME_S, VAPID_REUSE_S, vapidAuthorization, type VapidTokens } from '../src/webpush'
import { newDevice, readPush, verifyVapid } from './harness'

const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  body:
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
}

async function ecdhPair(publicKey: string, privateKey: string): Promise<CryptoKeyPair> {
  const raw = bytesOf(publicKey) as Uint8Array<ArrayBuffer>
  const jwk = { kty: 'EC', crv: 'P-256', x: b64url(raw.slice(1, 33)), y: b64url(raw.slice(33)), d: privateKey }
  const algorithm = { name: 'ECDH', namedCurve: 'P-256' }
  return {
    privateKey: await crypto.subtle.importKey('jwk', jwk, algorithm, true, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', raw, algorithm, true, []),
  }
}

describe('the payload, encrypted to one device (RFC 8291)', () => {
  test("RFC 8291's worked example, to the byte, from its own keys and salt", async () => {
    const body = await encryptPayload({
      plaintext: new TextEncoder().encode(RFC.plaintext),
      uaPublic: bytesOf(RFC.uaPublic) as Uint8Array,
      authSecret: bytesOf(RFC.auth) as Uint8Array,
      ephemeral: await ecdhPair(RFC.asPublic, RFC.asPrivate),
      salt: bytesOf(RFC.salt) as Uint8Array,
    })
    expect(b64url(body)).toBe(RFC.body)
    expect(body.length).toBe(144)
  })

  test('a round trip with fresh keys: a decrypt written separately reads exactly what was sent', async () => {
    const device = await newDevice()
    const payload = { v: 1, title: '@ada liked your page', body: '“Bouncing dots” ✓', tag: 'likes', path: '/p/9' }
    const body = await encryptPayload({ plaintext: new TextEncoder().encode(JSON.stringify(payload)), uaPublic: device.publicRaw, authSecret: device.auth })
    expect(await readPush(device, body)).toEqual(payload)
    expect(new DataView(body.buffer).getUint32(16)).toBe(RECORD_SIZE)
  })

  test('another device cannot read it', async () => {
    const [mine, other] = [await newDevice(), await newDevice()]
    const body = await encryptPayload({ plaintext: new TextEncoder().encode('{}'), uaPublic: mine.publicRaw, authSecret: mine.auth })
    await expect(readPush(other, body)).rejects.toThrow()
  })
})

describe('the key, and the signature on every request (RFC 8292)', () => {
  test('a generated key is a P-256 JWK with both halves; its public half is the 65 bytes the browser takes', async () => {
    const raw = await generateVapidKey()
    const key = parseVapidKey(raw)
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual(['crv', 'd', 'kty', 'x', 'y'])
    const pub = bytesOf(key?.publicKey ?? '')
    expect(pub?.length).toBe(65)
    expect(pub?.[0]).toBe(4)
  })

  test('anything that is not a whole P-256 key is no key at all', async () => {
    const good = JSON.parse(await generateVapidKey())
    for (const raw of [undefined, '', '   ', 'not json', '[]', JSON.stringify({ ...good, crv: 'P-384' }), JSON.stringify({ ...good, d: undefined }), JSON.stringify({ ...good, x: 'short' })]) {
      expect(parseVapidKey(raw), String(raw)).toBeNull()
    }
  })

  test('the header verifies under the key it names, for the push service origin, within 12 hours, with a mailto subject', async () => {
    const key = parseVapidKey(await generateVapidKey())
    if (!key) throw new Error('no key')
    const now = Date.parse('2026-12-01T12:00:00Z')
    const { claims, header, key: k } = await verifyVapid(await vapidAuthorization(key, 'https://fcm.googleapis.com/fcm/send/abc:def', now, 'mailto:hello@splown.com'))
    expect(k).toBe(key.publicKey)
    expect(header.alg).toBe('ES256')
    expect(claims).toEqual({ aud: 'https://fcm.googleapis.com', exp: now / 1000 + VAPID_LIFETIME_S, sub: 'mailto:hello@splown.com' })
  })

  test('a token is signed once an hour per push service, not for every request', async () => {
    const key = parseVapidKey(await generateVapidKey())
    if (!key) throw new Error('no key')
    const start = Date.parse('2026-12-01T12:00:00Z')
    const tokens: VapidTokens = new Map()
    const first = await vapidAuthorization(key, 'https://fcm.googleapis.com/a', start, 'mailto:hello@splown.com', tokens)
    expect(await vapidAuthorization(key, 'https://fcm.googleapis.com/b', start + 60_000, 'mailto:hello@splown.com', tokens)).toBe(first)
    expect(await vapidAuthorization(key, 'https://fcm.googleapis.com/a', start + VAPID_REUSE_S * 1000, 'mailto:hello@splown.com', tokens)).not.toBe(first)
  })

  test('a header signed by another key does not verify under this one', async () => {
    const [mine, other] = [parseVapidKey(await generateVapidKey()), parseVapidKey(await generateVapidKey())]
    if (!mine || !other) throw new Error('no key')
    const header = await vapidAuthorization(other, 'https://fcm.googleapis.com/x', Date.now(), 'mailto:hello@splown.com')
    await expect(verifyVapid(header.replace(/k=.*$/, `k=${mine.publicKey}`))).rejects.toThrow()
  })
})
