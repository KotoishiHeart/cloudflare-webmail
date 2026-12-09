-- Two more sparse-slice partial indexes, following migration 0020.
-- The archive folder holds no messages at all (COUNT(*) = 0), so its
-- index costs zero rows to build, yet every archive load currently
-- scans the whole mailbox to find nothing; the index makes that load
-- read nothing. The outbox holds only transient draft/queued/sending/
-- failed mail, a handful of rows at most, with the same full-scan
-- problem. A whole-table index would not fit the free tier's 100k
-- rows/day write limit; these cover only their slices.
CREATE INDEX idx_messages_mailbox_archive_list
  ON messages(mailbox_id, is_deleted, received_at DESC, id DESC)
  WHERE is_archived = 1;
CREATE INDEX idx_messages_mailbox_outbox_list
  ON messages(mailbox_id, is_deleted, received_at DESC, id DESC)
  WHERE direction = 'outbound'
    AND status IN ('draft', 'queued', 'sending', 'failed');
