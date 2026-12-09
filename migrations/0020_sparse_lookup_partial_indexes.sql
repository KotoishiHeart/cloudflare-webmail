-- Partial indexes for lookups that only match a small slice of a big
-- table. A whole-table index on messages costs one D1 row write per
-- row (about 250k rows, over the free tier's 100k rows/day limit), so
-- each of these covers only its sparse slice; the build writes one
-- row per covered row, which is tiny for each of these.
-- Spam folder list: the list query walks the mailbox in received_at
-- order testing is_spam per row, so opening the spam folder scanned
-- the whole mailbox (production: about 55k rows read per load).
CREATE INDEX idx_messages_mailbox_spam_list
  ON messages(mailbox_id, is_deleted, received_at DESC, id DESC)
  WHERE is_spam = 1;
-- Starred list: the same sparse-slice scan for is_starred.
CREATE INDEX idx_messages_mailbox_starred_list
  ON messages(mailbox_id, is_deleted, received_at DESC, id DESC)
  WHERE is_starred = 1;
-- Staging cleanup: the query looks for stored handoffs whose staging
-- object is not deleted yet, but the existing index cannot filter
-- staging_deleted, so every run scanned about 4.5k stored rows to
-- find 2 pending ones (production: about 916k rows read a day). The
-- partial index holds only the pending rows.
CREATE INDEX idx_inbound_handoffs_cleanup_pending
  ON inbound_handoffs(updated_at)
  WHERE status = 'stored' AND staging_deleted = 0;
