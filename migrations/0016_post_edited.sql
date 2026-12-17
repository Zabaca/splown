-- A page's person can change its title, its caption and the page itself after posting (docs/adr/0020, 2026-12-16). Additive
-- only: one nullable column, every row that exists has none (it was never edited), no table is rebuilt and no row is touched.
-- The Worker deployed before this file keeps working while it runs and after: it names every column it reads and never
-- reads this one.
--
-- `edited_at` is when the title, the caption or the page last CHANGED (an edit that sends what is already there is not one),
-- in milliseconds like `created_at`. The post shows an "edited" mark with it, the API gives it as `edited_at`, the sitemap
-- uses it as the page's lastmod, and the frames of the post page and the cards add it to the page's address as `v`, so a
-- browser that kept the old page for its minute asks again. A reply is never edited, so it stays null there.
ALTER TABLE posts ADD COLUMN edited_at INTEGER;
