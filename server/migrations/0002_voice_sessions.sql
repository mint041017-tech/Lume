-- 0002_voice_sessions.sql — 第 4 步：语音会话租约（设备会话绑定、换设备替换、权限撤销）

CREATE TABLE IF NOT EXISTS voice_sessions (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_voice_sessions_user ON voice_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_group ON voice_sessions(group_id);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_session ON voice_sessions(session_hash);
