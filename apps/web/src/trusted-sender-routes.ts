import type { AccessIdentity } from './access-auth.js';
import { apiError } from './api-response.js';
import {
  getTrustedSenders,
  removeTrustedSender,
} from './trusted-sender-api.js';

// Trusted-sender routes, kept out of the main router so it stays under
// the module line cap. Returns null when the path is not a
// trusted-senders route.
export async function routeTrustedSenders(
  request: Request,
  db: D1Database,
  identity: AccessIdentity,
  pathname: string,
): Promise<Response | null> {
  const list = pathname.match(/^\/api\/mailboxes\/([^/]+)\/trusted-senders$/u);
  if (list !== null) {
    if (request.method === 'GET') return getTrustedSenders(db, identity, list[1] ?? '');
    return apiError('method_not_allowed', 405, 'GET');
  }
  const item = pathname.match(/^\/api\/mailboxes\/([^/]+)\/trusted-senders\/(.+)$/u);
  if (item !== null) {
    if (request.method !== 'DELETE') return apiError('method_not_allowed', 405, 'DELETE');
    let senderAddress: string;
    try {
      senderAddress = decodeURIComponent(item[2] ?? '');
    } catch {
      return apiError('invalid_request', 400);
    }
    return removeTrustedSender(request, db, identity, item[1] ?? '', senderAddress);
  }
  return null;
}
