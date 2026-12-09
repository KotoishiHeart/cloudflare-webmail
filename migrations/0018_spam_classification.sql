ALTER TABLE messages ADD COLUMN is_spam INTEGER NOT NULL DEFAULT 0
  CHECK (is_spam IN (0, 1));
ALTER TABLE messages ADD COLUMN spam_score REAL
  CHECK (spam_score IS NULL OR (spam_score >= 0 AND spam_score <= 1));
ALTER TABLE messages ADD COLUMN spam_reason TEXT NOT NULL DEFAULT ''
  CHECK (length(spam_reason) <= 512);
ALTER TABLE messages ADD COLUMN spam_checked_at INTEGER
  CHECK (spam_checked_at IS NULL OR spam_checked_at > 0);

CREATE INDEX idx_messages_mailbox_spam_checked
  ON messages(mailbox_id, spam_checked_at, received_at DESC)
  WHERE direction = 'inbound';
