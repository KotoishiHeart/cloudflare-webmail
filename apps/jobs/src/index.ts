import { handleDeadLetterBatch } from './dead-letter-consumer.js';
import { recoverRequestedDeadLetters } from './dead-letter-recovery.js';
import { handleInboundBatch } from './inbound-consumer.js';
import { recoverInboundHandoffs } from './inbound-recovery.js';
import { handleOutboundBatch } from './outbound-consumer.js';
import { recoverOutboundDeliveries } from './outbound-recovery.js';
import { resolveJobsQueueNames } from './queue-names.js';
import { runSpamBackfill } from './spam-classification.js';
import { createWorkersAiCall } from './spam-classifier.js';
import { reconcileInboundStaging } from './staging-reconciliation.js';
import { auditCanonicalStorage } from './storage-audit.js';
import { processApprovedRetentionRuns } from './retention-runner.js';
import { pruneExpiredEvents } from '@cf-webmail/database';
import { createSmtp2goMailer } from './smtp2go-mailer.js';

export const MAINTENANCE_TASKS = [
  'inbound_handoff',
  'dead_letter',
  'outbound',
  'staging',
  'storage_audit',
  'retention',
  'event_retention',
  'spam_backfill',
] as const;

type MaintenanceTask = typeof MAINTENANCE_TASKS[number];

export default {
  async queue(batch: MessageBatch<unknown>, env: JobsEnv): Promise<void> {
    const names = resolveJobsQueueNames(env);
    if (
      batch.queue === names.inboundDlq
      || batch.queue === names.outboundDlq
    ) {
      await handleDeadLetterBatch(batch.queue, batch.messages, env.DB, Date.now(), names);
      return;
    }
    if (batch.queue === names.inbound) {
      await handleInboundBatch(batch.messages, {
        db: env.DB,
        rawEmails: env.RAW_EMAILS,
        now: Date.now,
        llm: createWorkersAiCall(env.AI),
      });
      return;
    }
    if (batch.queue === names.outbound) {
      await handleOutboundBatch(batch.messages, {
        db: env.DB,
        rawEmails: env.RAW_EMAILS,
        mailer: createSmtp2goMailer(env.SMTP2GO_API_KEY),
        now: Date.now,
      });
      return;
    }
    console.error(JSON.stringify({ event: 'queue.unknown', queue: batch.queue }));
    batch.retryAll({ delaySeconds: 0 });
  },

  async scheduled(controller: ScheduledController, env: JobsEnv): Promise<void> {
    const now = Date.now();
    // Workers Free permits 50 external-service requests per invocation. Run a
    // single bounded maintenance task each minute instead of aggregating them.
    const task = selectMaintenanceTask(controller.scheduledTime);
    try {
      const result = await runMaintenanceTask(task, env, now);
      console.log(JSON.stringify({ event: `${task}.recovery_completed`, result }));
    } catch (error) {
      console.error(JSON.stringify({
        event: `${task}.recovery_failed`,
        errorType: error instanceof Error ? error.name : typeof error,
      }));
      throw error;
    }
  },
} satisfies ExportedHandler<JobsEnv>;

export function selectMaintenanceTask(scheduledTime: number): MaintenanceTask {
  const minute = Math.floor(scheduledTime / 60_000);
  return MAINTENANCE_TASKS[minute % MAINTENANCE_TASKS.length]!;
}

function runMaintenanceTask(
  task: MaintenanceTask,
  env: JobsEnv,
  now: number,
): Promise<unknown> {
  switch (task) {
    case 'inbound_handoff':
      return recoverInboundHandoffs(env.DB, env.INBOUND_QUEUE, now);
    case 'dead_letter':
      return recoverRequestedDeadLetters(env.DB, env.INBOUND_QUEUE, env.OUTBOUND_QUEUE, now);
    case 'outbound':
      return recoverOutboundDeliveries(env.DB, env.OUTBOUND_QUEUE, now);
    case 'staging':
      return reconcileInboundStaging(env.DB, env.RAW_EMAILS, env.INBOUND_QUEUE, now);
    case 'storage_audit':
      return auditCanonicalStorage(env.DB, env.RAW_EMAILS, now);
    case 'retention':
      return processApprovedRetentionRuns(env.DB, env.RAW_EMAILS);
    case 'event_retention':
      return pruneExpiredEvents(env.DB, now);
    case 'spam_backfill':
      return runSpamBackfill(env.DB, env.RAW_EMAILS, createWorkersAiCall(env.AI), now);
  }
}
