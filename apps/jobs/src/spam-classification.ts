import {
  applySpamVerdict,
  findUnclassifiedInbound,
  isKnownSender,
  isTrustedSender,
  listMailboxIds,
  type UnclassifiedInboundMessage,
} from '@cf-webmail/database';
import {
  classifySpamMail,
  spamThresholdFor,
  type SpamDecisionCall,
} from './spam-classifier.js';
import { errorType } from './inbound-errors.js';

// How many unclassified messages one backfill run classifies, and how
// far back it looks. The cron runs one maintenance task per minute and
// the backfill task comes around about every eight minutes, so this
// moves roughly forty messages an hour without ever trying to
// re-classify the whole archive at once.
export const SPAM_BACKFILL_BATCH = 5;
export const SPAM_BACKFILL_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

// How far back a mailed correspondent still counts as trusted. Matches
// the backfill window; older correspondents fall through to the model.
export const KNOWN_SENDER_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

export type SpamMessageInput = {
  mailboxId: string;
  messageId: string;
  senderAddress: string;
  sender: string;
  subject: string;
  bodyText: string;
  authPass: boolean | null;
};

export type SpamClassificationResult = {
  classified: boolean;
  markedSpam: boolean;
};

// Classifies one message and records the verdict, without ever failing
// the caller: mail must be stored even when the model is unavailable,
// and an unclassified message is simply retried by the backfill later.
export async function applySpamClassificationSafely(
  db: D1Database,
  llm: SpamDecisionCall | undefined,
  message: SpamMessageInput,
  now: number,
  source: 'inbound' | 'backfill',
): Promise<SpamClassificationResult> {
  try {
    const address = message.senderAddress !== ''
      ? message.senderAddress
      : extractSenderAddress(message.sender);
    if (await isKnownSender(db, message.mailboxId, address, now - KNOWN_SENDER_WINDOW_MS)) {
      await applySpamVerdict(db, message.mailboxId, message.messageId, {
        isSpam: false,
        score: 0,
        reason: 'known-sender',
      }, now);
      return { classified: true, markedSpam: false };
    }
    // A trusted sender skips the model only when this message really
    // authenticated for the sender domain. A spoofed From address fails
    // authentication (authPass false or unknown) and falls through to
    // the model, so it cannot ride on the trusted entry.
    if (
      message.authPass === true
      && await isTrustedSender(db, message.mailboxId, address)
    ) {
      await applySpamVerdict(db, message.mailboxId, message.messageId, {
        isSpam: false,
        score: 0,
        reason: 'trusted-sender',
      }, now);
      return { classified: true, markedSpam: false };
    }
    const score = await classifySpamMail(llm, {
      sender: message.sender,
      subject: message.subject,
      bodyText: message.bodyText,
    });
    if (score === null) {
      console.log(JSON.stringify({
        event: 'spam.classify_unavailable',
        messageId: message.messageId,
        source,
      }));
      return { classified: false, markedSpam: false };
    }
    const isSpam = score >= spamThresholdFor(source);
    await applySpamVerdict(db, message.mailboxId, message.messageId, {
      isSpam,
      score,
      reason: '',
    }, now);
    console.log(JSON.stringify({
      event: 'spam.classified',
      messageId: message.messageId,
      source,
      isSpam,
      score,
    }));
    return { classified: true, markedSpam: isSpam };
  } catch (error) {
    console.warn(JSON.stringify({
      event: 'spam.classify_failed',
      messageId: message.messageId,
      source,
      errorType: errorType(error),
      error: error instanceof Error ? error.message : String(error),
    }));
    return { classified: false, markedSpam: false };
  }
}

export type SpamBackfillResult = {
  scanned: number;
  classified: number;
  markedSpam: number;
};

export async function runSpamBackfill(
  db: D1Database,
  rawEmails: Pick<R2Bucket, 'get'>,
  llm: SpamDecisionCall | undefined,
  now: number,
): Promise<SpamBackfillResult> {
  // One lookup per mailbox so each seeks its own slice of the spam
  // index (mailbox_id first) instead of scanning every inbound message
  // to find the unclassified ones. The per-run budget stays five in
  // total; a mailbox with a backlog drains over successive runs.
  const since = now - SPAM_BACKFILL_WINDOW_MS;
  const candidates: UnclassifiedInboundMessage[] = [];
  for (const mailboxId of await listMailboxIds(db)) {
    if (candidates.length >= SPAM_BACKFILL_BATCH) break;
    const found = await findUnclassifiedInbound(
      db,
      SPAM_BACKFILL_BATCH - candidates.length,
      since,
      mailboxId,
    );
    candidates.push(...found);
  }
  let classified = 0;
  let markedSpam = 0;
  for (const candidate of candidates) {
    const bodyText = (await loadBodyText(rawEmails, candidate.bodyTextKey))
      ?? candidate.textPreview ?? '';
    const result = await applySpamClassificationSafely(db, llm, {
      mailboxId: candidate.mailboxId,
      messageId: candidate.id,
      senderAddress: '',
      sender: candidate.sender,
      subject: candidate.subject,
      bodyText,
      authPass: candidate.authPass === 1
        ? true
        : candidate.authPass === 0 ? false : null,
    }, now, 'backfill');
    if (result.classified) classified += 1;
    if (result.markedSpam) markedSpam += 1;
  }
  return { scanned: candidates.length, classified, markedSpam };
}

export function extractSenderAddress(formatted: string): string {
  const bracket = formatted.match(/<([^<>]+)>/u);
  const address = (bracket?.[1] ?? formatted).trim().toLowerCase();
  return address;
}

async function loadBodyText(
  rawEmails: Pick<R2Bucket, 'get'>,
  bodyTextKey: string | null,
): Promise<string | null> {
  if (bodyTextKey === null) return null;
  try {
    const object = await rawEmails.get(bodyTextKey);
    if (object === null) return null;
    return await object.text();
  } catch {
    return null;
  }
}
