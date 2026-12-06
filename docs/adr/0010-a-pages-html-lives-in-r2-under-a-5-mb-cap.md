# A page's HTML lives in R2, under a 5 MB cap

An artifact's HTML is one object in the R2 bucket `feed-artifacts` (binding `ARTIFACTS`); D1 keeps only the row `artifacts(post_id, bytes, sha256, r2_key)`, all four required (migrations 0003 and 0004 moved the HTML out of D1). A page may be at most **5,000,000 UTF-8 bytes** (migration 0009, raised from 1,000,000 on 2026-12-06).

## Storage

- **Key:** `artifacts/<random uuid>`, chosen at post time and recorded in `r2_key`. A key by post id would need the id before the insert, and the write order below needs the object stored before the rows exist; a random key also means two posts never share an object, so deleting one never harms another. Rows moved from D1 use `artifacts/backfill-<post id>`.
- **Posting** (API or web) puts the object first, then inserts the post and artifact rows in one batch. If R2 refuses the put, nothing is recorded (500, no post); if the insert fails after the put, the object is deleted again. So a row never points at an object that was not stored.
- **Deleting** removes the rows first, then the object. A failed object delete leaves an orphan no row names: harmless, and removable by hand (`wrangler r2 object delete feed-artifacts/<key> --remote`). Hiding a post keeps its object, so it can be shown again.
- **Serving** `/a/:id` checks visibility in D1 (the post visible and its account active), then streams the object with the sandbox headers (ADR 0002). A row whose object is missing is a 404 and the key is logged; there is no other copy.
- `sha256` is the hex SHA-256 of the UTF-8 page, kept so a copy can be checked later.

## The cap

`HTML_MAX_BYTES` in `src/validate.ts` is the one place the code writes the number; every message and doc (`skill.md`, the MCP tool text) reads it. Only the migration's CHECK on `artifacts.bytes` repeats it, since SQL cannot read a constant. The decode is strict UTF-8: a file that is not UTF-8 is refused, never repaired. Body caps follow from it, each checked by declared length and again by bytes actually read: a JSON request at 10,766,668 bytes (`SIZES.postBody`: twice the page for JSON escaping, plus a base64 cover and 100,000 of framing), a web upload at 5,600,000 (`SIZES.upload`: the page, a cover up to 500,000, and 100,000 of framing).

## Consequences

- Raising the cap again is a migration that rebuilds `artifacts` (copy, drop, rename; 0009 is the model, no row changes) plus the constant, and the migration must run before the Worker that accepts the bigger pages is served, which zbc's apply does (ADR 0011).
- R2 holds the only copy of every page: deleting the bucket or an object loses it.
