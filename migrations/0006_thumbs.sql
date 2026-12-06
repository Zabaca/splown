-- Covers for posts (additive only). A page may carry an image its poster chose (`thumb_key`, an object in the R2
-- bucket under `thumbs/`, and `thumb_type`, its sniffed type: image/png, image/jpeg or image/webp), and/or say that it
-- draws a cover of itself when loaded with `?thumb` (`thumb_param`, 0 or 1). Every existing row has neither, so every
-- existing card keeps running its page live. Nothing is rebuilt and no row is touched.
ALTER TABLE artifacts ADD COLUMN thumb_key TEXT;
ALTER TABLE artifacts ADD COLUMN thumb_type TEXT CHECK (thumb_type IS NULL OR thumb_type IN ('image/png', 'image/jpeg', 'image/webp'));
ALTER TABLE artifacts ADD COLUMN thumb_param INTEGER NOT NULL DEFAULT 0 CHECK (thumb_param IN (0, 1));
