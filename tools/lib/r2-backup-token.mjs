import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseOptions } from './ops-cli.mjs';
import { readAuthToken, writeKeysFile } from './r2-token-credentials.mjs';

// Mint a dedicated, least-privilege Cloudflare API token for R2 S3
// backup downloads and write it to the backup keys file.
//
// Wrangler has no command to create API tokens, so this goes through
// the Cloudflare API directly (POST /accounts/{id}/tokens). The S3
// keypair is derived exactly as the R2 docs specify: the Access Key ID
// is the token id, and the Secret Access Key is the SHA-256 hash of the
// token value. Only Object Read is requested, scoped to a single
// bucket, because the backup S3 path only downloads objects.
//
// Auth: CLOUDFLARE_API_TOKEN, or the wrangler OAuth token from the
// local wrangler config (wrangler login). The created token value is
// never printed; only the Access Key ID is reported, and the secret
// is written to the keys file (mode 600) and nowhere else.
export const R2_PERMISSION_GROUPS = {
  read: {
    id: '6a018a9f2fc74eb6b293b0c548f38b39',
    name: 'Workers R2 Storage Bucket Item Read',
  },
  write: {
    id: '2efd5506f9c8494dacb1fa10a3e7d5b6',
    name: 'Workers R2 Storage Bucket Item Write',
  },
};

const API_BASE = 'https://api.cloudflare.com/client/v4';

export function deriveS3Keypair(tokenId, tokenValue) {
  if (typeof tokenId !== 'string' || !/^[0-9a-f]{32}$/iu.test(tokenId)) {
    throw new Error('API token id must be a 32-character hex string');
  }
  if (typeof tokenValue !== 'string' || tokenValue.length === 0) {
    throw new Error('API token value is required');
  }
  return {
    accessKeyId: tokenId,
    secretAccessKey: createHash('sha256').update(tokenValue).digest('hex'),
  };
}

export function r2BucketResource(accountId, bucket) {
  return `com.cloudflare.edge.r2.bucket.${accountId}_default_${bucket}`;
}

export function buildTokenRequest({ name, accountId, bucket, permission }) {
  const groups = permission === 'read-write'
    ? [R2_PERMISSION_GROUPS.read, R2_PERMISSION_GROUPS.write]
    : [R2_PERMISSION_GROUPS.read];
  return {
    name,
    policies: [
      {
        effect: 'allow',
        permission_groups: groups.map((group) => ({ id: group.id })),
        resources: { [r2BucketResource(accountId, bucket)]: '*' },
      },
    ],
  };
}

export function findPermissionGroup(groups, name) {
  const group = (Array.isArray(groups) ? groups : []).find((item) => item?.name === name);
  if (!group?.id) throw new Error(`R2 permission group not found: ${name}`);
  return { id: group.id, name };
}

export async function callCloudflareApi(fetchImpl, authToken, method, path, body) {
  const response = await fetchImpl(`${API_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${authToken}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.success !== true) {
    const errors = (payload?.errors ?? []).map((item) => `${item?.code ?? ''} ${item?.message ?? ''}`.trim()).filter(Boolean);
    const detail = errors.length > 0 ? errors.join('; ') : `HTTP ${response.status}`;
    const error = new Error(`Cloudflare API request failed: ${detail}`);
    error.apiErrors = payload?.errors ?? [];
    throw error;
  }
  return payload.result;
}

export async function listPermissionGroups({ fetch: fetchImpl, authToken, accountId }) {
  const result = await callCloudflareApi(
    fetchImpl, authToken, 'GET', `/accounts/${accountId}/tokens/permission_groups`,
  );
  return Array.isArray(result) ? result : [];
}

export async function createAccountToken({ fetch: fetchImpl, authToken, accountId, body }) {
  const result = await callCloudflareApi(
    fetchImpl, authToken, 'POST', `/accounts/${accountId}/tokens`, body,
  );
  if (typeof result?.id !== 'string' || typeof result?.value !== 'string') {
    throw new Error('Cloudflare API did not return a token id and value');
  }
  return { id: result.id, value: result.value };
}

// Mint the token, retrying once with freshly listed permission groups
// when the API reports the pinned group UUIDs as invalid (code 9106).
export async function mintR2BackupToken({ fetch: fetchImpl, authToken, accountId, bucket, name, permission }) {
  try {
    return await createAccountToken({
      fetch: fetchImpl,
      authToken,
      accountId,
      body: buildTokenRequest({ name, accountId, bucket, permission }),
    });
  } catch (error) {
    const invalidGroups = (error.apiErrors ?? []).some((item) => Number(item?.code) === 9106);
    if (!invalidGroups) throw error;
    const groups = await listPermissionGroups({ fetch: fetchImpl, authToken, accountId });
    const wanted = permission === 'read-write'
      ? [R2_PERMISSION_GROUPS.read.name, R2_PERMISSION_GROUPS.write.name]
      : [R2_PERMISSION_GROUPS.read.name];
    const found = wanted.map((item) => findPermissionGroup(groups, item));
    return createAccountToken({
      fetch: fetchImpl,
      authToken,
      accountId,
      body: {
        name,
        policies: [
          {
            effect: 'allow',
            permission_groups: found.map((group) => ({ id: group.id })),
            resources: { [r2BucketResource(accountId, bucket)]: '*' },
          },
        ],
      },
    });
  }
}

export async function runCreateR2BackupTokenCli(argv, io = defaultIo()) {
  const options = parseOptions(argv);
  if (options.help) {
    io.stdout(usage());
    return 0;
  }
  const permission = options.permission ?? 'read';
  if (permission !== 'read' && permission !== 'read-write') {
    throw new Error('--permission must be read or read-write');
  }
  const keysFile = resolve(options['keys-file'] ?? 'ops/r2-backup-keys.json');
  let accountId = options.account;
  let bucket = options.bucket;
  if (accountId === undefined || bucket === undefined) {
    const manifestPath = resolve(options.manifest ?? 'ops/deployment.production.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    accountId ??= manifest?.accountId;
    bucket ??= manifest?.resources?.r2?.bucket;
  }
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error('account id is required: pass --account or a manifest with accountId');
  }
  if (typeof bucket !== 'string' || bucket === '') {
    throw new Error('bucket is required: pass --bucket or a manifest with resources.r2.bucket');
  }
  const name = options.name ?? `cf-webmail-backup-r2-${permission}`;
  const authToken = await readAuthToken({ env: io.env ?? process.env, home: io.homedir?.() ?? homedir() });
  if (authToken === null) {
    throw new Error('no Cloudflare auth token found: set CLOUDFLARE_API_TOKEN or run npx wrangler login');
  }
  const token = await mintR2BackupToken({
    fetch: io.fetch ?? globalThis.fetch,
    authToken,
    accountId,
    bucket,
    name,
    permission,
  });
  const keypair = deriveS3Keypair(token.id, token.value);
  const output = await writeKeysFile(
    keysFile,
    { accountId, ...keypair },
    { force: Boolean(options.force) },
  );
  io.stdout(`R2 backup token created for bucket ${bucket} (${permission})\n`);
  io.stdout(`Access Key ID: ${keypair.accessKeyId}\n`);
  io.stdout(`Keys file written: ${output}\n`);
  return 0;
}

function defaultIo() {
  return {
    fetch: globalThis.fetch,
    env: process.env,
    homedir: () => homedir(),
    stdout: (value) => process.stdout.write(value),
    log: (value) => process.stderr.write(value),
  };
}

function usage() {
  return `Create a dedicated R2 API token for backup downloads and write it to the backup keys file\n\n`
    + `  create-r2-backup-token [--account ID] [--bucket NAME] [--keys-file FILE]\n`
    + `    [--manifest FILE] [--name TOKEN-NAME] [--permission read|read-write] [--force]\n\n`
    + `  Account and bucket default to the production manifest\n`
    + `  (ops/deployment.production.json). Permission defaults to read, which is\n`
    + `  all the backup S3 download needs. Auth comes from CLOUDFLARE_API_TOKEN\n`
    + `  or the wrangler login. The keys file is refused when it already exists\n`
    + `  unless --force is given. The token value is never printed.\n`;
}
