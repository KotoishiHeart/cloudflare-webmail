import {
  createExecutionContext,
  createMessageBatch,
  env,
  getQueueResult,
} from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildInboundQueuePayloadKey,
  type InboundQueueMessage,
} from '@cf-webmail/contracts';
import {
  findUnclassifiedInbound,
  isKnownSender,
  listMailboxIds,
  listWebMessages,
  provisionMailboxWithOwner,
  provisionUserWithIdentity,
} from '@cf-webmail/database';
import { handleInboundEmail, type InboundEmail } from '../apps/ingest/src/email-handler.js';
import jobsWorker from '../apps/jobs/src/index.js';
import { runSpamBackfill } from '../apps/jobs/src/spam-classification.js';
import { createWorkersAiCall } from '../apps/jobs/src/spam-classifier.js';

const NOW = Date.UTC(2026, 6, 16, 13);
const USER_ID = '019c315c-1f20-7000-8000-000000000201';
const MAILBOX_ID = '019c315c-1f20-7000-8000-000000000202';
const ACCOUNT_EMAIL = 'jobs-inbox@example.com';

describe('Queue MIME persistence', () => {
  beforeAll(async () => {
    await provisionUserWithIdentity(env.DB, {
      userId: USER_ID,
      email: 'jobs-owner@example.com',
      identity: {
        issuer: 'https://team.cloudflareaccess.com',
        subject: 'jobs-owner',
      },
      now: NOW,
    });
    await provisionMailboxWithOwner(env.DB, {
      mailboxId: MAILBOX_ID,
      ownerUserId: USER_ID,
      address: ACCOUNT_EMAIL,
      now: NOW,
    });
  });

  it('parses MIME, persists canonical R2 objects, and acknowledges the message', async () => {
    const raw = multipartEmail('first');
    const queued = await stageInbound(raw, '019c315c-1f20-7000-8000-000000000203');
    const queueResult = await dispatchQueue(queued, 'queue-message-203');

    expect(queueResult.explicitAcks).toContain('queue-message-203');
    expect(queueResult.retryMessages).toEqual([]);
    const row = await env.DB.prepare(`
      SELECT id, mailbox_id, status, subject, sender, recipients,
        raw_key, raw_sha256, body_text_key, attachment_count, text_preview
      FROM messages WHERE id = ?
    `).bind(queued.messageId).first<Record<string, string | number | null>>();
    expect(row).toMatchObject({
      id: queued.messageId,
      mailbox_id: MAILBOX_ID,
      status: 'ready',
      subject: 'テスト',
      attachment_count: 1,
    });
    expect(String(row?.sender)).toContain('sender@example.net');
    expect(String(row?.recipients)).toContain(ACCOUNT_EMAIL);
    expect(String(row?.text_preview)).toContain('plain body');
    expect(String(row?.raw_sha256)).toMatch(/^[0-9a-f]{64}$/u);

    await expect(env.RAW_EMAILS.get(queued.rawKey)).resolves.toBeNull();
    await expect(env.RAW_EMAILS.get(
      buildInboundQueuePayloadKey(queued.rawKey),
    )).resolves.toBeNull();
    const rawObject = await env.RAW_EMAILS.get(String(row?.raw_key));
    expect(rawObject).not.toBeNull();
    await expect(rawObject?.text()).resolves.toBe(raw);

    const bodyObject = await env.RAW_EMAILS.get(String(row?.body_text_key));
    expect(bodyObject).not.toBeNull();
    await expect(bodyObject?.text()).resolves.toContain('plain body');

    const attachment = await env.DB.prepare(`
      SELECT filename, content_type, size, sha256, storage_key
      FROM attachments WHERE message_id = ? AND ordinal = 0
    `).bind(queued.messageId).first<Record<string, string | number>>();
    expect(attachment).toMatchObject({
      filename: 'hello.txt',
      content_type: 'text/plain',
      size: 16,
    });
    expect(String(attachment?.sha256)).toMatch(/^[0-9a-f]{64}$/u);
    const attachmentObject = await env.RAW_EMAILS.get(String(attachment?.storage_key));
    expect(attachmentObject).not.toBeNull();
    await expect(attachmentObject?.text()).resolves.toBe('hello attachment');
    const handoff = await env.DB.prepare(`
      SELECT status, attempt_count, staging_deleted, stored_message_id
      FROM inbound_handoffs WHERE message_id = ?
    `).bind(queued.messageId).first<Record<string, string | number | null>>();
    expect(handoff).toMatchObject({
      status: 'stored',
      attempt_count: 1,
      staging_deleted: 1,
      stored_message_id: queued.messageId,
    });
  });

  it('flags LLM-judged spam into the spam folder and leaves ham in the inbox', async () => {
    const spamQueued = await stageInbound(
      plainTextEmail('sender@example.net', 'You won a prize', 'Click here to claim your prize now.'),
      '019c315c-1f20-7000-8000-000000000210',
    );
    const spamResult = await dispatchQueue(spamQueued, 'queue-message-210', 1, 'cf-webmail-v2-inbound', {
      ...env,
      AI: fakeAi(0.95),
    });
    expect(spamResult.explicitAcks).toContain('queue-message-210');
    const spamRow = await env.DB.prepare(`
      SELECT is_spam, spam_score, spam_reason, spam_checked_at FROM messages WHERE id = ?
    `).bind(spamQueued.messageId).first<Record<string, number | string | null>>();
    expect(spamRow).toMatchObject({
      is_spam: 1,
      spam_score: 0.95,
      spam_reason: '',
    });
    expect(Number(spamRow?.spam_checked_at)).toBeGreaterThan(0);

    const hamQueued = await stageInbound(
      plainTextEmail('sender@example.net', 'Lunch tomorrow', 'Shall we meet at noon?'),
      '019c315c-1f20-7000-8000-000000000211',
    );
    const hamResult = await dispatchQueue(hamQueued, 'queue-message-211', 1, 'cf-webmail-v2-inbound', {
      ...env,
      AI: fakeAi(0.1),
    });
    expect(hamResult.explicitAcks).toContain('queue-message-211');
    const hamRow = await env.DB.prepare(`
      SELECT is_spam, spam_score FROM messages WHERE id = ?
    `).bind(hamQueued.messageId).first<Record<string, number | null>>();
    expect(hamRow).toMatchObject({ is_spam: 0, spam_score: 0.1 });

    const spamFolder = await listWebMessages(env.DB, MAILBOX_ID, {
      folder: 'spam', limit: 10, cursor: null, filters: emptyFilters(),
    });
    expect(spamFolder.messages.map((message) => message.id)).toContain(spamQueued.messageId);
    expect(spamFolder.messages.map((message) => message.id)).not.toContain(hamQueued.messageId);
    const inbox = await listWebMessages(env.DB, MAILBOX_ID, {
      folder: 'inbox', limit: 10, cursor: null, filters: emptyFilters(),
    });
    expect(inbox.messages.map((message) => message.id)).toContain(hamQueued.messageId);
    expect(inbox.messages.map((message) => message.id)).not.toContain(spamQueued.messageId);
  });

  it('trusts mail from the mailbox’s own address without calling the model', async () => {
    const ownQueued = await stageInbound(
      plainTextEmail(ACCOUNT_EMAIL, 'Note to self', 'Remember to check the oven.'),
      '019c315c-1f20-7000-8000-000000000212',
    );
    const calls: string[] = [];
    const result = await dispatchQueue(ownQueued, 'queue-message-212', 1, 'cf-webmail-v2-inbound', {
      ...env,
      AI: {
        run: async () => {
          calls.push('called');
          return { answers: { spam: { noul: 0.99 } } };
        },
      } as unknown as typeof env.AI,
    });
    expect(result.explicitAcks).toContain('queue-message-212');
    expect(calls).toEqual([]);
    const row = await env.DB.prepare(`
      SELECT is_spam, spam_score, spam_reason FROM messages WHERE id = ?
    `).bind(ownQueued.messageId).first<Record<string, number | string | null>>();
    expect(row).toMatchObject({ is_spam: 0, spam_score: 0, spam_reason: 'known-sender' });
  });

  it('only trusts senders mailed within the recent window', async () => {
    // The outbound check must not scan every outbound message the
    // mailbox ever sent: it is bounded to the recent window, so a
    // correspondent from longer ago falls through to the model.
    const day = 24 * 60 * 60 * 1000;
    // created_at stays at the mail's date while updated_at is now, so the
    // backfill test's created_at alignment (which touches every
    // unclassified row) cannot break updated_at >= created_at.
    const insertOutbound = (id: string, address: string, receivedAt: number, sha: string) => env.DB.prepare(`
      INSERT INTO messages (id, mailbox_id, direction, status, delivered_to,
        received_at, raw_key, raw_sha256, raw_etag, raw_size, recipients, created_at, updated_at)
      VALUES (?, ?, 'outbound', 'sent', ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).bind(id, MAILBOX_ID, address, receivedAt, `raw/${id.slice(-4)}`, sha, `etag-${id.slice(-4)}`, address, receivedAt, NOW).run();
    await insertOutbound(
      '019c315c-1f20-7000-8000-000000000214', 'recent@example.net', NOW, 'a'.repeat(64),
    );
    await insertOutbound(
      '019c315c-1f20-7000-8000-000000000215', 'old@example.net', NOW - 91 * day, 'b'.repeat(64),
    );
    const since = NOW - 90 * day;
    expect(await isKnownSender(env.DB, MAILBOX_ID, 'recent@example.net', since)).toBe(true);
    expect(await isKnownSender(env.DB, MAILBOX_ID, 'old@example.net', since)).toBe(false);
    expect(await isKnownSender(env.DB, MAILBOX_ID, 'never@example.net', since)).toBe(false);
  });

  it('acknowledges an exact Queue redelivery without duplicating rows', async () => {
    const raw = multipartEmail('redelivery');
    const queued = await stageInbound(raw, '019c315c-1f20-7000-8000-000000000204');
    const first = await dispatchQueue(queued, 'queue-message-204-first');
    const second = await dispatchQueue(queued, 'queue-message-204-second', 2);

    expect(first.explicitAcks).toContain('queue-message-204-first');
    expect(second.explicitAcks).toContain('queue-message-204-second');
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM messages WHERE id = ?')
      .bind(queued.messageId)
      .first<{ count: number }>();
    expect(count?.count).toBe(1);
    const attachmentCount = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM attachments WHERE message_id = ?',
    ).bind(queued.messageId)
      .first<{ count: number }>();
    expect(attachmentCount?.count).toBe(1);
  });

  it('deduplicates equal raw content across different ingestion IDs', async () => {
    const raw = multipartEmail('content-duplicate');
    const original = await stageInbound(raw, '019c315c-1f20-7000-8000-000000000205');
    const duplicate = await stageInbound(raw, '019c315c-1f20-7000-8000-000000000206');
    const originalResult = await dispatchQueue(original, 'queue-message-205');
    const duplicateResult = await dispatchQueue(duplicate, 'queue-message-206');

    expect(originalResult.explicitAcks).toContain('queue-message-205');
    expect(duplicateResult.explicitAcks).toContain('queue-message-206');
    const count = await env.DB.prepare('SELECT COUNT(*) AS count FROM messages WHERE id = ?')
      .bind(duplicate.messageId)
      .first<{ count: number }>();
    expect(count?.count).toBe(0);
    const existing = await env.DB.prepare(`
      SELECT COUNT(*) AS count FROM messages
      WHERE mailbox_id = ? AND id = ?
    `).bind(MAILBOX_ID, original.messageId)
      .first<{ count: number }>();
    expect(existing?.count).toBe(1);
    await expect(env.RAW_EMAILS.get(duplicate.rawKey)).resolves.toBeNull();
    await expect(env.RAW_EMAILS.get(
      `mailboxes/${MAILBOX_ID}/messages/${duplicate.messageId}/raw.eml`,
    )).resolves.toBeNull();
  });

  it('retries an invalid contract so configured DLQ handling can retain it', async () => {
    const result = await dispatchQueue({ schemaVersion: 999 }, 'queue-invalid');
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toEqual([{ msgId: 'queue-invalid' }]);
  });

  it('routes a staging-named Queue batch through the manifest Queue names', async () => {
    const raw = multipartEmail('staging');
    const queued = await stageInbound(raw, '019c315c-1f20-7000-8000-000000000207');
    const stagingEnv = {
      ...env,
      QUEUE_INBOUND_NAME: 'cf-webmail-staging-v2-inbound',
      QUEUE_INBOUND_DLQ_NAME: 'cf-webmail-staging-v2-inbound-dlq',
      QUEUE_OUTBOUND_NAME: 'cf-webmail-staging-v2-outbound',
      QUEUE_OUTBOUND_DLQ_NAME: 'cf-webmail-staging-v2-outbound-dlq',
    } as unknown as typeof env;
    const result = await dispatchQueue(
      queued, 'queue-message-207', 1, 'cf-webmail-staging-v2-inbound', stagingEnv,
    );
    expect(result.explicitAcks).toContain('queue-message-207');
    expect(result.retryMessages).toEqual([]);
    const row = await env.DB.prepare(`
      SELECT id, mailbox_id, status FROM messages WHERE id = ?
    `).bind(queued.messageId).first<Record<string, string | null>>();
    expect(row).toMatchObject({
      id: queued.messageId,
      mailbox_id: MAILBOX_ID,
      status: 'ready',
    });
  });

  it('does not process a batch from an unknown Queue', async () => {
    const raw = multipartEmail('unknown-queue');
    const queued = await stageInbound(raw, '019c315c-1f20-7000-8000-000000000208');
    const result = await dispatchQueue(
      queued, 'queue-message-208', 1, 'cf-webmail-unknown-v2-inbound',
    );
    expect(result.explicitAcks).toEqual([]);
    const row = await env.DB.prepare(`
      SELECT id FROM messages WHERE id = ?
    `).bind(queued.messageId).first<{ id: string }>();
    expect(row).toBeNull();
  });

  it('classifies unclassified mail in the backfill', async () => {
    // The queue handler stamps created_at with the real clock while the
    // staged messages carry the fixture's fictional received_at, so align
    // created_at first: applySpamVerdict sets updated_at to the backfill's
    // now, and the messages table requires updated_at >= created_at.
    const alignCreatedAt = () => env.DB.prepare(`
      UPDATE messages SET created_at = ? WHERE spam_checked_at IS NULL
    `).bind(NOW).run();
    await alignCreatedAt();
    // Earlier queue tests leave a few messages unclassified (they ran
    // without an AI binding). Mark them ham first so the backfill below
    // sees only the message staged here; ham does not move mail out of
    // the inbox, so this does not disturb the other tests.
    const cleanup = await runSpamBackfill(
      env.DB, env.RAW_EMAILS, createWorkersAiCall(fakeAi(0.1)), NOW,
    );
    expect(cleanup.scanned).toBeGreaterThan(0);
    expect(cleanup.classified).toBe(cleanup.scanned);
    expect(cleanup.markedSpam).toBe(0);

    const queued = await stageInbound(
      plainTextEmail('sender@example.net', 'Your prize is waiting', 'Your prize is waiting, click here to claim it now.'),
      '019c315c-1f20-7000-8000-000000000213',
    );
    const queuedResult = await dispatchQueue(queued, 'queue-message-213');
    expect(queuedResult.explicitAcks).toContain('queue-message-213');
    await alignCreatedAt();
    const before = await env.DB.prepare(`
      SELECT spam_checked_at FROM messages WHERE id = ?
    `).bind(queued.messageId).first<Record<string, number | null>>();
    expect(before?.spam_checked_at).toBeNull();

    // The lookup must return the camelCase fields the backfill reads:
    // selecting the snake_case columns unaliased left them undefined and
    // the backfill failed every message (staging tail, 2026-12-09).
    const candidates = await findUnclassifiedInbound(
      env.DB, 5, NOW - 90 * 24 * 60 * 60 * 1000,
    );
    expect(candidates.map((candidate) => candidate.id)).toEqual([queued.messageId]);
    expect(candidates[0]).toMatchObject({
      mailboxId: MAILBOX_ID,
      sender: expect.stringContaining('sender@example.net'),
      subject: 'Your prize is waiting',
      textPreview: expect.stringContaining('Your prize is waiting'),
      bodyTextKey: expect.stringContaining('body.txt'),
    });

    // The backfill must use the per-mailbox lookup so each run seeks the
    // spam index instead of scanning every inbound message (production:
    // about 100k rows read per run before this change).
    const perMailbox = await findUnclassifiedInbound(
      env.DB, 5, NOW - 90 * 24 * 60 * 60 * 1000, MAILBOX_ID,
    );
    expect(perMailbox.map((candidate) => candidate.id)).toEqual([queued.messageId]);
    const otherMailbox = await findUnclassifiedInbound(
      env.DB, 5, NOW - 90 * 24 * 60 * 60 * 1000,
      '019c315c-1f20-7000-8000-000000000299',
    );
    expect(otherMailbox).toEqual([]);
    expect(await listMailboxIds(env.DB)).toContain(MAILBOX_ID);

    const result = await runSpamBackfill(
      env.DB, env.RAW_EMAILS, createWorkersAiCall(fakeAi(0.95)), NOW,
    );
    expect(result).toEqual({ scanned: 1, classified: 1, markedSpam: 1 });
    const row = await env.DB.prepare(`
      SELECT is_spam, spam_score, spam_checked_at FROM messages WHERE id = ?
    `).bind(queued.messageId).first<Record<string, number | null>>();
    expect(row).toMatchObject({ is_spam: 1, spam_score: 0.95 });
    expect(Number(row?.spam_checked_at)).toBeGreaterThan(0);
  });
});

async function stageInbound(raw: string, messageId: string): Promise<InboundQueueMessage> {
  const bytes = new TextEncoder().encode(raw);
  let queued: InboundQueueMessage | undefined;
  const message = createEmail(raw, bytes);
  const result = await handleInboundEmail(message, {
    db: env.DB,
    rawEmails: env.RAW_EMAILS,
    enqueue: async (body) => {
      queued = body;
    },
  }, { messageId, receivedAt: NOW });
  expect(result.accepted).toBe(true);
  if (queued === undefined) throw new Error('expected an enqueued message');
  return queued;
}

async function dispatchQueue(
  body: unknown,
  queueId: string,
  attempts = 1,
  queueName = 'cf-webmail-v2-inbound',
  queueEnv: typeof env = env,
) {
  const batch = createMessageBatch(queueName, [{
    id: queueId,
    timestamp: new Date(NOW),
    attempts,
    body,
  }]);
  const ctx = createExecutionContext();
  await jobsWorker.queue(batch, queueEnv);
  return getQueueResult(batch, ctx);
}

function createEmail(raw: string, bytes: Uint8Array): InboundEmail {
  const headers = new Headers();
  for (const line of (raw.split('\r\n\r\n', 1)[0] ?? '').split('\r\n')) {
    const separator = line.indexOf(':');
    if (separator > 0) headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  return {
    from: 'sender@example.net',
    to: ACCOUNT_EMAIL,
    headers,
    raw: new Blob([bytes.slice().buffer]).stream(),
    rawSize: bytes.byteLength,
    setReject: vi.fn(),
  };
}

function multipartEmail(label: string): string {
  return [
    'From: Sender <sender@example.net>',
    `To: Inbox <${ACCOUNT_EMAIL}>`,
    'Subject: =?UTF-8?B?44OG44K544OI?=',
    'Message-ID: <jobs-test@example.net>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer"',
    '',
    '--outer',
    'Content-Type: text/plain; charset=utf-8',
    '',
    `plain body ${label}`,
    '--outer',
    'Content-Type: text/plain; name="hello.txt"',
    'Content-Disposition: attachment; filename="hello.txt"',
    'Content-Transfer-Encoding: base64',
    '',
    'aGVsbG8gYXR0YWNobWVudA==',
    '--outer--',
    '',
  ].join('\r\n');
}

function plainTextEmail(from: string, subject: string, body: string): string {
  return [
    `From: Sender <${from}>`,
    `To: Inbox <${ACCOUNT_EMAIL}>`,
    `Subject: ${subject}`,
    'Message-ID: <spam-test@example.net>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    '',
  ].join('\r\n');
}

function fakeAi(probability: number): typeof env.AI {
  return new FakeAiWithOptions(probability) as unknown as typeof env.AI;
}

// The Workers AI binding's run is a method that touches private fields,
// so it breaks when called detached from its binding (the live error is
// "Cannot set properties of undefined (setting '#options')"). The fake
// reproduces that: its run writes a private field, so a detached call
// throws the same way the real binding does.
class FakeAiWithOptions {
  #options: Record<string, unknown> = {};

  constructor(private probability: number) {}

  async run(): Promise<{ answers: { spam: { noul: number } } }> {
    this.#options = { called: true };
    return { answers: { spam: { noul: this.probability } } };
  }
}

function emptyFilters() {
  return {
    query: '',
    from: '',
    to: '',
    domain: '',
    dateFrom: null,
    dateToExclusive: null,
    attachment: 'any' as const,
    read: 'any' as const,
    starred: 'any' as const,
    minimumBytes: null,
    maximumBytes: null,
    quickFilter: 'all' as const,
    labelId: '',
    todayStart: NOW,
    sevenDaysAgo: NOW - 7 * 24 * 60 * 60 * 1000,
  };
}
