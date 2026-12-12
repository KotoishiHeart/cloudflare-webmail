-- Trusted senders: a sender the user explicitly marked as not-spam, so
-- later mail from that address skips the spam model. Trust is per
-- mailbox and per full address, never per domain. Whether a later
-- message may use the trust is decided at classification time from
-- the message's auth_pass, so this table records only the address.
-- The table starts empty, so creating it costs almost no D1 rows.
CREATE TABLE trusted_senders (
  mailbox_id TEXT NOT NULL,
  sender_address TEXT NOT NULL
    CHECK (length(sender_address) BETWEEN 3 AND 320),
  source TEXT NOT NULL DEFAULT 'manual-unmark'
    CHECK (source IN ('manual-unmark')),
  created_at INTEGER NOT NULL
    CHECK (created_at > 0),
  PRIMARY KEY (mailbox_id, sender_address),
  FOREIGN KEY (mailbox_id) REFERENCES mailboxes(id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

-- Whether the sender domain passed SPF or DKIM authentication aligned
-- to the From domain (1), failed it (0), or is unknown (NULL: stored
-- before this column existed, or the Authentication-Results header was
-- absent). ALTER TABLE ADD COLUMN only changes the schema, so it costs
-- almost no D1 rows.
ALTER TABLE messages ADD COLUMN auth_pass INTEGER
  CHECK (auth_pass IS NULL OR auth_pass IN (0, 1));
