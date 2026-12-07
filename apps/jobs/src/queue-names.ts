import {
  INBOUND_DEAD_LETTER_QUEUE_NAME,
  INBOUND_QUEUE_NAME,
  OUTBOUND_DEAD_LETTER_QUEUE_NAME,
  OUTBOUND_QUEUE_NAME,
} from '@cf-webmail/contracts';

export type JobsQueueNames = {
  inbound: string;
  inboundDlq: string;
  outbound: string;
  outboundDlq: string;
};

export type QueueNameEnv = {
  QUEUE_INBOUND_NAME?: string | null;
  QUEUE_INBOUND_DLQ_NAME?: string | null;
  QUEUE_OUTBOUND_NAME?: string | null;
  QUEUE_OUTBOUND_DLQ_NAME?: string | null;
};

// Queue names come from the deployment manifest, so a staging deployment
// uses different names than production. The generated Worker config injects
// them as vars; the production constants below are only the fallback for
// environments without vars (local development and tests).
export function resolveJobsQueueNames(env: QueueNameEnv): JobsQueueNames {
  return {
    inbound: env.QUEUE_INBOUND_NAME || INBOUND_QUEUE_NAME,
    inboundDlq: env.QUEUE_INBOUND_DLQ_NAME || INBOUND_DEAD_LETTER_QUEUE_NAME,
    outbound: env.QUEUE_OUTBOUND_NAME || OUTBOUND_QUEUE_NAME,
    outboundDlq: env.QUEUE_OUTBOUND_DLQ_NAME || OUTBOUND_DEAD_LETTER_QUEUE_NAME,
  };
}
