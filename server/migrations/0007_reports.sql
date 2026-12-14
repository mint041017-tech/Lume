-- 群组举报与处理记录（§2.4）
CREATE TABLE IF NOT EXISTS group_reports (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id TEXT,
  category TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('warning', 'mute', 'remove', 'no_action')),
  decision_note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_group_reports_group
  ON group_reports(group_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_group_reports_target
  ON group_reports(group_id, target_user_id);

CREATE TABLE IF NOT EXISTS group_moderation_log (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  report_id TEXT REFERENCES group_reports(id) ON DELETE SET NULL,
  actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('warning', 'mute', 'unmute', 'remove', 'no_action', 'note')),
  note TEXT NOT NULL DEFAULT '',
  duration_seconds INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_group_moderation_log_group
  ON group_moderation_log(group_id, created_at DESC);
