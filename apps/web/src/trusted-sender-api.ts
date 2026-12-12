import {
  authorizeMailboxAccess,
  listTrustedSenders,
  mailboxRoleGrants,
  removeTrustedSender as deleteTrustedSender,
} from '@cf-webmail/database';
import type { AccessIdentity } from './access-auth.js';
import { requestIsSameOrigin } from './api-input.js';
import { apiData, apiError } from './api-response.js';

export async function getTrustedSenders(
  db: D1Database,
  identity: AccessIdentity,
  mailboxId: string,
): Promise<Response> {
  const access = await authorizeMailboxAccess(db, identity, mailboxId, 'read');
  if (!access.allowed) return apiError('mailbox_not_found', 404);
  return apiData({ trustedSenders: await listTrustedSenders(db, access.mailboxId) });
}

export async function removeTrustedSender(
  request: Request,
  db: D1Database,
  identity: AccessIdentity,
  mailboxId: string,
  senderAddress: string,
): Promise<Response> {
  if (!requestIsSameOrigin(request)) return apiError('cross_origin_request_denied', 403);
  const access = await authorizeMailboxAccess(db, identity, mailboxId, 'read');
  if (!access.allowed) return apiError('mailbox_not_found', 404);
  if (!mailboxRoleGrants(access.role, 'manage')) return apiError('insufficient_role', 403);
  const deleted = await deleteTrustedSender(db, access.mailboxId, senderAddress);
  return deleted ? apiData({ deleted: true }) : apiError('trusted_sender_not_found', 404);
}
