-- Unlisted pages (docs/adr/0018, 2026-12-15). Additive only: three nullable-or-defaulted columns on posts and two indexes.
-- No table is rebuilt, no row is rewritten and no index is dropped. Every row that exists becomes public with no unlisted
-- address, which is what it was. The Worker deployed before this file keeps working while it runs and after: it never
-- names a new column, a page it posts is public (the default), and it still names posts_by_standing, which stays.
--
-- `visibility` is a column of its own and not a `status`, because the operator's hide and restore move `status` between
-- 'visible' and 'hidden' (ADR 0016) and a page kept off the feeds would come back public after a restore.
-- 'unlisted' is a page on no feed, profile or mail that opens only at its unlisted address (`unlisted_key`).
ALTER TABLE posts ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'unlisted'));

-- The random part of the unlisted address: 22 base64url characters (128 bits), made by the Worker. Set when a page, or a
-- reply under one, is made unlisted, and kept for good: a page made public keeps it, so an address already shared still
-- opens it. Unique where set; a public page that never was unlisted has none.
ALTER TABLE posts ADD COLUMN unlisted_key TEXT;
CREATE UNIQUE INDEX posts_by_unlisted_key ON posts (unlisted_key) WHERE unlisted_key IS NOT NULL;

-- When a page became public, when that was not when it was posted: set by the first change from unlisted to public (and,
-- for a page that was public from the start, by its first change to unlisted, as its posting time). Null for a page
-- that is public and never was unlisted. Standing reads it in place of the posting hour (src/standing.ts).
ALTER TABLE posts ADD COLUMN public_at INTEGER;

-- Home's one index walk again, for public pages only: the same expression as posts_by_standing, and a WHERE that adds
-- visibility. The window query names this index and repeats its WHERE word for word (src/home.ts). posts_by_standing
-- stays until no deployed Worker names it; a later migration drops it.
CREATE INDEX posts_by_standing_public ON posts (COALESCE(standing, created_at / 3600000.0) DESC, account_id)
  WHERE reply_to IS NULL AND kind = 'artifact' AND status = 'visible' AND visibility = 'public';
