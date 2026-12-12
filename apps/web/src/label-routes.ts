import type { AccessIdentity } from './access-auth.js';
import { apiError } from './api-response.js';
import {
  createLabel,
  getLabels,
  patchLabel,
  putMessageLabels,
  removeLabel,
} from './label-api.js';

// Label routes, kept out of the main router so it stays under the
// module line cap. Returns null when the path is not a label route.
export async function routeLabels(
  request: Request,
  env: Pick<WebEnv, 'DB'>,
  identity: AccessIdentity,
  pathname: string,
  now: number,
): Promise<Response | null> {
  const mailboxLabels = pathname.match(/^\/api\/mailboxes\/([^/]+)\/labels$/u);
  if (mailboxLabels !== null) {
    if (request.method === 'GET') return getLabels(env.DB, identity, mailboxLabels[1] ?? '');
    if (request.method === 'POST') {
      return createLabel(request, env.DB, identity, mailboxLabels[1] ?? '', now);
    }
    return apiError('method_not_allowed', 405, 'GET, POST');
  }

  const mailboxLabel = pathname.match(/^\/api\/mailboxes\/([^/]+)\/labels\/([^/]+)$/u);
  if (mailboxLabel !== null) {
    if (request.method === 'PATCH') {
      return patchLabel(
        request,
        env.DB,
        identity,
        mailboxLabel[1] ?? '',
        mailboxLabel[2] ?? '',
        now,
      );
    }
    if (request.method === 'DELETE') {
      return removeLabel(
        request,
        env.DB,
        identity,
        mailboxLabel[1] ?? '',
        mailboxLabel[2] ?? '',
      );
    }
    return apiError('method_not_allowed', 405, 'PATCH, DELETE');
  }

  const messageLabels = pathname.match(/^\/api\/messages\/([^/]+)\/labels$/u);
  if (messageLabels !== null) {
    return request.method === 'PUT'
      ? putMessageLabels(request, env.DB, identity, messageLabels[1] ?? '', now)
      : apiError('method_not_allowed', 405, 'PUT');
  }
  return null;
}
