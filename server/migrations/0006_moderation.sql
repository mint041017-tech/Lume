-- 群组禁言：muted_until 为毫秒时间戳（空表示未禁言）
ALTER TABLE group_members ADD COLUMN muted_until INTEGER;
CREATE INDEX IF NOT EXISTS idx_group_members_muted
  ON group_members(group_id, muted_until);
