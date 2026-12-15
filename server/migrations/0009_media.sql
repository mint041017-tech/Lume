-- 0009_media.sql — 头像与群组图标（§2.6 图片范围）

ALTER TABLE users ADD COLUMN avatar_key TEXT;
ALTER TABLE users ADD COLUMN avatar_updated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE groups ADD COLUMN icon_key TEXT;
ALTER TABLE groups ADD COLUMN icon_updated_at INTEGER NOT NULL DEFAULT 0;
