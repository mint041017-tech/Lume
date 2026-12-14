-- 0003_chat.sql — 第 7 步：文字聊天、引用、附件与消息保留期限

ALTER TABLE groups ADD COLUMN retention_days INTEGER;

ALTER TABLE messages ADD COLUMN reply_to_id TEXT REFERENCES messages(id);
ALTER TABLE messages ADD COLUMN expired_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_messages_channel_cursor ON messages(channel_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_reply ON messages(reply_to_id);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  uploader_id TEXT NOT NULL REFERENCES users(id),
  file_name TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
