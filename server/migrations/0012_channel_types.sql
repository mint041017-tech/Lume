-- 0012_channel_types.sql — 频道类型：文字频道（text）与语音频道（voice）
-- 说明：
--   1. 现有频道全部标记为文字频道（DEFAULT 'text'）。
--   2. 为每个已有群组补建一个语音频道：优先「开黑」，冲突回退「语音频道」，
--      仍冲突则使用「开黑-<4位随机>」。
--   3. 清理指向文字频道的活跃语音数据（旧模型下所有频道都被当作语音频道）。
-- 迁移仅执行一次，无需重复执行保护。

ALTER TABLE channels
  ADD COLUMN type TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'voice'));

-- 为每个已有群组补建一个默认语音频道
INSERT INTO channels (id, group_id, name, type, created_at, created_by)
SELECT
  lower(hex(randomblob(16))),
  g.id,
  CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM channels c WHERE c.group_id = g.id AND c.name = '开黑'
    ) THEN '开黑'
    WHEN NOT EXISTS (
      SELECT 1 FROM channels c WHERE c.group_id = g.id AND c.name = '语音频道'
    ) THEN '语音频道'
    ELSE '开黑-' || lower(hex(randomblob(2)))
  END,
  'voice',
  CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
  g.owner_id
FROM groups g;

-- 清理指向文字频道的活跃语音会话与语音邀请（旧数据中它们可能挂在原频道上）
DELETE FROM voice_sessions
WHERE channel_id IN (SELECT id FROM channels WHERE type = 'text');

DELETE FROM voice_invites
WHERE channel_id IN (SELECT id FROM channels WHERE type = 'text');
