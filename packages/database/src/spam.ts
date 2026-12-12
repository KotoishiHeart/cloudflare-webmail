import { normalizeId, requireTimestamp } from './validation.js';

export type SpamVerdictInput = {
  isSpam: boolean;
  score: number;
  reason: string;
};

export type UnclassifiedInboundMessage = {
  id: string;
  mailboxId: string;
  sender: string;
  subject: string;
  textPreview: string;
  bodyTextKey: string | null;
  authPass: number | null;
};

export type TrustedSender = {
  senderAddress: string;
  createdAt: number;
};

// A sender the user explicitly marked as not-spam for this mailbox.
// Trust alone never skips classification: the caller must also confirm
// the message authenticated for the sender domain (auth_pass = 1), so
// a spoofed From address cannot ride on a trusted entry.
export async function isTrustedSender(
  db: D1Database,
  mailboxIdInput: string,
  senderAddressInput: string,
): Promise<boolean> {
  const mailboxId = normalizeId(mailboxIdInput, 'mailboxId');
  const address = senderAddressInput.trim().toLowerCase();
  if (address === '') return false;
  const row = await db.prepare(`
    SELECT 1 FROM trusted_senders
    WHERE mailbox_id = ? AND sender_address = ?
    LIMIT 1
  `).bind(mailboxId, address).first();
  return row !== null;
}

// Records a sender as trusted for a mailbox. Idempotent: marking the
// same sender again keeps the original entry.
export async function recordTrustedSender(
  db: D1Database,
  mailboxIdInput: string,
  senderAddressInput: string,
  nowInput: number,
): Promise<void> {
  const mailboxId = normalizeId(mailboxIdInput, 'mailboxId');
  const address = senderAddressInput.trim().toLowerCase();
  if (address === '') return;
  const now = requireTimestamp(nowInput);
  await db.prepare(`
    INSERT OR IGNORE INTO trusted_senders
      (mailbox_id, sender_address, source, created_at)
    VALUES (?, ?, 'manual-unmark', ?)
  `).bind(mailboxId, address, now).run();
}

export async function listTrustedSenders(
  db: D1Database,
  mailboxIdInput: string,
): Promise<TrustedSender[]> {
  const mailboxId = normalizeId(mailboxIdInput, 'mailboxId');
  const result = await db.prepare(`
    SELECT sender_address AS senderAddress, created_at AS createdAt
    FROM trusted_senders
    WHERE mailbox_id = ?
    ORDER BY sender_address ASC
  `).bind(mailboxId).all<TrustedSender>();
  return result.results;
}

export async function removeTrustedSender(
  db: D1Database,
  mailboxIdInput: string,
  senderAddressInput: string,
): Promise<boolean> {
  const mailboxId = normalizeId(mailboxIdInput, 'mailboxId');
  const address = senderAddressInput.trim().toLowerCase();
  if (address === '') return false;
  const result = await db.prepare(`
    DELETE FROM trusted_senders
    WHERE mailbox_id = ? AND sender_address = ?
  `).bind(mailboxId, address).run();
  return Number(result.meta.changes ?? 0) > 0;
}

// Extracts the bare address from a formatted sender ("Name <a@b>" or
// a bare address). The stored sender column keeps the formatted form,
// so the unmark hook needs this to record the trusted address.
export function extractSenderAddress(formatted: string): string {
  const bracket = formatted.match(/<([^<>]+)>/u);
  return (bracket?.[1] ?? formatted).trim().toLowerCase();
}

// Records an LLM spam verdict on a message. The flag is what the spam
// folder reads; the score and reason are kept so the user can see why
// the message was (or was not) separated.
export async function applySpamVerdict(
  db: D1Database,
  mailboxIdInput: string,
  messageIdInput: string,
  verdict: SpamVerdictInput,
  nowInput: number,
): Promise<void> {
  const mailboxId = normalizeId(mailboxIdInput, 'mailboxId');
  const messageId = normalizeId(messageIdInput, 'messageId');
  const now = requireTimestamp(nowInput);
  if (verdict.score < 0 || verdict.score > 1) {
    throw new Error('spam score must be between 0 and 1');
  }
  await db.prepare(`
    UPDATE messages
    SET is_spam = ?, spam_score = ?, spam_reason = ?, spam_checked_at = ?,
      updated_at = ?
    WHERE id = ? AND mailbox_id = ?
  `).bind(
    verdict.isSpam ? 1 : 0,
    verdict.score,
    verdict.reason.slice(0, 512),
    now,
    now,
    messageId,
    mailboxId,
  ).run();
}

// A sender the user has already mailed, or one of the mailbox's own
// addresses, is trusted: classifying their mail as spam would almost
// certainly be a false positive. The bare address is matched against
// outbound recipients because that column stores formatted addresses.
// The outbound check only looks back to `since`: without the bound it
// scanned every outbound message the mailbox ever sent (production:
// about 33k rows per classification), and a leading-wildcard LIKE
// cannot use an index. A correspondent from longer ago simply falls
// through to the model instead of being auto-trusted.
export async function isKnownSender(
  db: D1Database,
  mailboxIdInput: string,
  senderAddressInput: string,
  sinceInput: number,
): Promise<boolean> {
  const mailboxId = normalizeId(mailboxIdInput, 'mailboxId');
  const address = senderAddressInput.trim().toLowerCase();
  if (address === '') return false;
  const own = await db.prepare(`
    SELECT 1 FROM mailbox_addresses
    WHERE mailbox_id = ? AND lower(address) = ?
    LIMIT 1
  `).bind(mailboxId, address).first();
  if (own !== null) return true;
  const since = requireTimestamp(sinceInput);
  const pattern = `%${address.replaceAll('%', '^%').replaceAll('_', '^_')}%`;
  const mailed = await db.prepare(`
    SELECT 1 FROM messages
    WHERE mailbox_id = ? AND direction = 'outbound'
      AND received_at >= ?
      AND lower(recipients) LIKE ? ESCAPE '^'
    LIMIT 1
  `).bind(mailboxId, since, pattern).first();
  return mailed !== null;
}

// The next inbound messages still awaiting a spam verdict, newest first.
// The backfill only looks back this far so a single run never tries to
// re-classify the whole archive. Pass a mailbox id whenever one is known:
// with it the lookup seeks the (mailbox_id, spam_checked_at, received_at)
// index, while the global form scans every inbound message (production:
// about 100k rows read per run) and must not be used by the backfill.
export async function findUnclassifiedInbound(
  db: D1Database,
  limitInput: number,
  sinceInput: number,
  mailboxIdInput?: string,
): Promise<UnclassifiedInboundMessage[]> {
  const limit = Math.floor(limitInput);
  if (limit < 1 || limit > 50) throw new Error('unclassified lookup requires 1 to 50 messages');
  const since = requireTimestamp(sinceInput);
  const mailboxId = mailboxIdInput === undefined
    ? null
    : normalizeId(mailboxIdInput, 'mailboxId');
  const result = await db.prepare(`
    SELECT id, mailbox_id AS mailboxId, sender, subject,
      text_preview AS textPreview, body_text_key AS bodyTextKey,
      auth_pass AS authPass
    FROM messages
    WHERE direction = 'inbound' AND spam_checked_at IS NULL
      AND received_at >= ?
      ${mailboxId === null ? '' : 'AND mailbox_id = ?'}
    ORDER BY received_at DESC, id DESC
    LIMIT ?
  `).bind(...(mailboxId === null ? [since, limit] : [since, mailboxId, limit])).all<UnclassifiedInboundMessage>();
  return result.results;
}
