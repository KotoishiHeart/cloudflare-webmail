import {
  buildInboundQueuePayloadKey,
  type InboundQueueMessage,
} from '@cf-webmail/contracts';
import {
  beginInboundHandoffProcessing,
  completeInboundHandoff,
  findInboundMessageByContent,
  findInboundMessageById,
  activeMailboxOwnsPrimaryAddress,
  applyIncomingMailRulesSafely,
  persistInboundMessage,
  recordDeliveryEventSafely,
  resolveStorageIssuesForKeys,
} from '@cf-webmail/database';
import { PermanentInboundError, errorType } from './inbound-errors.js';
import { parseAndHashRawEmail } from './mime-parser.js';
import { prepareMessage, toMessageRecord } from './prepared-message.js';
import { storePreparedMessage } from './r2-message-store.js';
import { applySpamClassificationSafely } from './spam-classification.js';
import type { SpamDecisionCall } from './spam-classifier.js';
import { loadValidatedStagedRaw } from './staged-raw.js';

export type InboundProcessorDependencies = {
  db: D1Database;
  rawEmails: Pick<R2Bucket, 'get' | 'put' | 'delete'>;
  now(): number;
  llm?: SpamDecisionCall | undefined;
};

export type InboundProcessResult = {
  messageId: string;
  status: 'stored' | 'duplicate';
  stagingDeleted: boolean;
};

export async function processInboundQueueMessage(
  queueMessage: InboundQueueMessage,
  dependencies: InboundProcessorDependencies,
): Promise<InboundProcessResult> {
  await beginInboundHandoffProcessing(
    dependencies.db,
    queueMessage.messageId,
    dependencies.now(),
  );
  const existingId = await findInboundMessageById(dependencies.db, queueMessage.messageId);
  if (existingId !== null) {
    if (existingId.mailboxId !== queueMessage.mailboxId) {
      throw new PermanentInboundError('message-id-collision', 'message ID belongs to another mailbox');
    }
    return completeDuplicate(dependencies, queueMessage, existingId.id);
  }

  if (!await activeMailboxOwnsPrimaryAddress(
    dependencies.db,
    queueMessage.mailboxId,
    queueMessage.accountEmail,
  )) {
    throw new PermanentInboundError('mailbox-mismatch', 'mailbox and account address do not match');
  }

  const staged = await loadValidatedStagedRaw(dependencies.rawEmails, queueMessage);
  const parsed = await parseAndHashRawEmail(staged.body);
  if (parsed.parseErrorType !== null) {
    console.warn(JSON.stringify({
      event: 'inbound.mime_quarantined',
      messageId: queueMessage.messageId,
      errorType: parsed.parseErrorType,
    }));
  }

  const existingContent = await findInboundMessageByContent(
    dependencies.db,
    queueMessage.mailboxId,
    parsed.rawSha256,
  );
  if (existingContent !== null) {
    return completeDuplicate(dependencies, queueMessage, existingContent.id);
  }

  const now = dependencies.now();
  const prepared = await prepareMessage(
    queueMessage,
    parsed.email,
    parsed.parseErrorType,
    now,
  );
  const stored = await storePreparedMessage(
    dependencies.rawEmails,
    queueMessage,
    prepared,
    parsed.rawSha256,
  );
  const record = toMessageRecord(
    queueMessage,
    prepared,
    parsed.rawSha256,
    stored.rawEtag,
    now,
  );
  const result = await persistInboundMessage(dependencies.db, record);
  if (result.created) {
    // Classification never blocks storage: on any failure the message
    // stays unclassified and the backfill retries it later.
    const from = prepared.parsed?.from;
    await applySpamClassificationSafely(
      dependencies.db,
      dependencies.llm,
      {
        mailboxId: result.message.mailboxId,
        messageId: result.message.id,
        senderAddress: from !== undefined && 'address' in from ? from.address ?? '' : '',
        sender: record.sender,
        subject: record.subject,
        bodyText: prepared.bodyText,
        authPass: record.authPass,
      },
      now,
      'inbound',
    );
  }
  const rules = await applyIncomingMailRulesSafely(
    dependencies.db,
    result.message.mailboxId,
    result.message.id,
    dependencies.now(),
  );
  if (rules.failed) {
    await recordDeliveryEventSafely(dependencies.db, {
      direction: 'inbound', stage: 'rules', status: 'failed', category: 'rule_apply_failed',
      severity: 'medium', mailboxId: result.message.mailboxId,
      messageId: result.message.id, summary: 'Message stored but incoming rule evaluation failed',
      details: { evaluated: rules.evaluated, matched: rules.matched }, now: dependencies.now(),
    });
  }
  const stagingDeleted = await deleteStaging(dependencies, queueMessage);
  await completeInboundHandoff(
    dependencies.db,
    queueMessage.messageId,
    result.message.id,
    stagingDeleted,
    dependencies.now(),
  );
  await resolveStagingIssues(dependencies, queueMessage, stagingDeleted);
  await recordDeliveryEventSafely(dependencies.db, {
    direction: 'inbound', stage: 'completed', status: 'succeeded',
    category: result.created ? 'message_stored' : 'duplicate_message',
    mailboxId: result.message.mailboxId, messageId: result.message.id,
    summary: result.created ? 'Inbound message stored' : 'Inbound duplicate resolved',
    details: { stagingDeleted, quarantined: result.message.status === 'quarantined' },
    now: dependencies.now(),
  });
  console.log(JSON.stringify({
    event: result.created ? 'inbound.persisted' : 'inbound.duplicate',
    messageId: result.message.id,
    mailboxId: result.message.mailboxId,
    status: result.message.status,
  }));
  return {
    messageId: result.message.id,
    status: result.created ? 'stored' : 'duplicate',
    stagingDeleted,
  };
}

async function completeDuplicate(
  dependencies: InboundProcessorDependencies,
  queueMessage: InboundQueueMessage,
  storedMessageId: string,
): Promise<InboundProcessResult> {
  await applyIncomingMailRulesSafely(
    dependencies.db,
    queueMessage.mailboxId,
    storedMessageId,
    dependencies.now(),
  );
  const stagingDeleted = await deleteStaging(dependencies, queueMessage);
  await completeInboundHandoff(
    dependencies.db,
    queueMessage.messageId,
    storedMessageId,
    stagingDeleted,
    dependencies.now(),
  );
  await resolveStagingIssues(dependencies, queueMessage, stagingDeleted);
  await recordDeliveryEventSafely(dependencies.db, {
    direction: 'inbound', stage: 'completed', status: 'succeeded',
    category: 'duplicate_message', mailboxId: queueMessage.mailboxId,
    messageId: storedMessageId, summary: 'Inbound duplicate resolved',
    details: { stagingDeleted }, now: dependencies.now(),
  });
  return duplicateResult(storedMessageId, stagingDeleted);
}

async function resolveStagingIssues(
  dependencies: InboundProcessorDependencies,
  queueMessage: InboundQueueMessage,
  stagingDeleted: boolean,
): Promise<void> {
  if (!stagingDeleted) return;
  await resolveStorageIssuesForKeys(dependencies.db, [
    queueMessage.rawKey,
    buildInboundQueuePayloadKey(queueMessage.rawKey),
  ], dependencies.now());
}

async function deleteStaging(
  dependencies: InboundProcessorDependencies,
  message: InboundQueueMessage,
): Promise<boolean> {
  try {
    await dependencies.rawEmails.delete([
      message.rawKey,
      buildInboundQueuePayloadKey(message.rawKey),
    ]);
    return true;
  } catch (error) {
    console.warn(JSON.stringify({
      event: 'inbound.staging_cleanup_failed',
      messageId: message.messageId,
      errorType: errorType(error),
    }));
    return false;
  }
}

function duplicateResult(messageId: string, stagingDeleted: boolean): InboundProcessResult {
  return { messageId, status: 'duplicate', stagingDeleted };
}
