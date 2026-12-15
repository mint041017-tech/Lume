-- 0011_dm_safety.sql — 私聊安全：参与者表、拉黑、举报、管理员处理与结果通知
-- 默认仍为一对一私聊；dm_thread_participants 为后续小范围多人群聊预留。

ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN dm_restricted_until INTEGER NOT NULL DEFAULT 0;

-- 首个注册的账号作为管理员（仅当当前数据库还没有管理员时生效）。
UPDATE users SET is_admin = 1
 WHERE rowid = (SELECT MIN(rowid) FROM users)
   AND NOT EXISTS (SELECT 1 FROM users WHERE is_admin = 1);

CREATE TABLE IF NOT EXISTS dm_thread_participants (
  thread_id TEXT NOT NULL REFERENCES dm_threads(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_dm_participants_user ON dm_thread_participants(user_id);

INSERT OR IGNORE INTO dm_thread_participants (thread_id, user_id, joined_at)
  SELECT id, user_low_id, created_at FROM dm_threads;
INSERT OR IGNORE INTO dm_thread_participants (thread_id, user_id, joined_at)
  SELECT id, user_high_id, created_at FROM dm_threads;

CREATE TABLE IF NOT EXISTS dm_blocks (
  blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_dm_blocks_blocked ON dm_blocks(blocked_id);

CREATE TABLE IF NOT EXISTS dm_reports (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES dm_threads(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT,
  category TEXT NOT NULL CHECK (category IN ('spam', 'abuse', 'harassment', 'other')),
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  resolution TEXT CHECK (resolution IS NULL OR resolution IN ('warning', 'restrict_dm', 'dismiss')),
  resolution_note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_dm_reports_reported ON dm_reports(reported_id, status);
CREATE INDEX IF NOT EXISTS idx_dm_reports_reporter ON dm_reports(reporter_id);
CREATE INDEX IF NOT EXISTS idx_dm_reports_status ON dm_reports(status, created_at);

CREATE TABLE IF NOT EXISTS dm_user_notices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'report_result',
  report_id TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dm_notices_user ON dm_user_notices(user_id, read_at, created_at);
