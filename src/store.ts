/**
 * Where an artifact's HTML lives: one R2 object per artifact in the bucket bound as ARTIFACTS, under a random key
 * (`artifacts/<uuid>`) that the `artifacts` row records in `r2_key`. D1 keeps only metadata (bytes, sha256), so no
 * timeline read ever loads a body.
 *
 * The order of writes is what keeps a post from pointing at nothing:
 *   - posting puts the object FIRST, then inserts the rows; if the insert fails the object is deleted again;
 *   - deleting removes the rows FIRST, then the object; if that delete fails the object is an orphan nobody can
 *     reach (its key is in no row), which costs a few kilobytes and breaks nothing.
 * A key by post id would need the id before the insert; a random key does not, and two posts never share an object.
 */
import { sha256Hex } from './crypto'
import type { Bucket } from './db'
import type { ThumbImage } from './thumb'

export const ARTIFACT_CONTENT_TYPE = 'text/html; charset=utf-8'

/** Put the page in the bucket and return the key to record. Throws if the bucket refuses; nothing is then recorded. */
export async function putArtifact(bucket: Bucket, html: string): Promise<{ key: string; sha256: string }> {
  const key = `artifacts/${crypto.randomUUID()}`
  await bucket.put(key, html, { httpMetadata: { contentType: ARTIFACT_CONTENT_TYPE } })
  return { key, sha256: await sha256Hex(html) }
}

/**
 * Put a checked cover image in the bucket, under its own prefix beside the artifacts, and return the key to record. The
 * key is random and the object is never overwritten: a replaced cover is a new key (and so a new address, which is what
 * lets it be cached for good), and the old object is dropped once the row names the new one.
 */
export async function putThumb(bucket: Bucket, image: ThumbImage): Promise<string> {
  const key = `thumbs/${crypto.randomUUID()}`
  await bucket.put(key, image.bytes, { httpMetadata: { contentType: image.type } })
  return key
}

/** Best effort, and never throws: a leftover object is harmless, a failed reply to the caller is not. */
export async function dropObject(bucket: Bucket, key: string | null | undefined): Promise<void> {
  if (!key) return
  try {
    await bucket.delete(key)
  } catch (error) {
    console.error(`could not delete artifact object ${key}`, error)
  }
}

/** The body as a stream, or null when the object is missing. */
export async function readObject(bucket: Bucket, key: string): Promise<ReadableStream | null> {
  return (await bucket.get(key))?.body ?? null
}
