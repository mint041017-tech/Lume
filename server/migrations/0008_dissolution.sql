-- 0008_dissolution.sql — 第 2.4 步：群组解散预告 / 撤销与语音频道历史记录
--
-- groups.dissolve_at：群组自动解散时间（毫秒时间戳），为空表示未设置预告。
-- groups.dissolve_revoked：是否已经使用过唯一一次撤销预告的机会（0/1）。
-- voice_history：语音频道进入/离开等历史状态，随群组删除一并清理，仅用于群主本机归档。

ALTER TABLE groups ADD COLUMN dissolve_at INTEGER;
ALTER TABLE groups ADD COLUMN dissolve_requested_at INTEGER;
ALTER TABLE groups ADD COLUMN dissolve_revoked INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS voice_history (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('joined', 'left', 'replaced')),
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_voice_history_group ON voice_history(group_id, at);
CREATE INDEX IF NOT EXISTS idx_groups_dissolve_at ON groups(dissolve_at);
