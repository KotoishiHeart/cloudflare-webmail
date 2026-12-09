-- Lets the known-sender check seek the mailbox's recent outbound mail
-- instead of scanning it. The check matches outbound recipients with a
-- leading-wildcard LIKE, which no index can serve, so the index narrows
-- the scan to outbound rows in the recent window and the LIKE filters
-- those. Partial on purpose: the full messages table is about 250k
-- rows, and one index entry costs one D1 row write, so a whole-table
-- index would not fit the free tier's 100k rows/day write limit.
-- Outbound is about 33k rows, which fits a single day's budget.
CREATE INDEX idx_messages_mailbox_outbound_received
  ON messages(mailbox_id, received_at DESC, id DESC)
  WHERE direction = 'outbound';
