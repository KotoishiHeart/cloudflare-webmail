import { chmod, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseOptions } from './ops-cli.mjs';
import {
  callCloudflareApi,
  deriveS3Keypair,
  mintR2BackupToken,
} from './r2-backup-token.mjs';
import { readAuthToken, writeKeysFile } from './r2-token-credentials.mjs';

// Create the project's Cloudflare tokens in one batch, split by actor
// so a leak in one place cannot reach the other environment.
//
//   staging-deploy: the GitHub Actions token for staging deploys.
//     Account permissions (Workers Scripts, D1, Workers R2 Storage,
//     Queues, Account Settings) plus zone permissions (Workers Routes,
//     Zone Settings) for danceylove.net. This is a rotation of the
//     existing staging token: after creating it, paste the value into
//     the GitHub secret, verify a staging deploy, then revoke the old
//     token. The token is printed once and saved locally (mode 600).
//   backup-r2-read: the read-only R2 S3 token for production backup
//     downloads, scoped to cf-webmail-raw. Written to the backup keys
//     file (mode 600).
//
// D1 has no token of its own: it is a permission on the API token.
// Staging D1 is covered by the staging-deploy token's D1 Write;
// production D1 is covered by the wrangler login on the operator PC,
// which also runs the production deploy. The Access service token and
// the SMTP2GO keys are separate credentials and are not created here.
//
// Permission groups are resolved by exact name and scope at runtime
// (GET /accounts/{id}/tokens/permission_groups), because the API keys
// off stable ids, not names, and names are renamed. Creating account
// tokens needs a parent credential with Account API Tokens Write
// (the wrangler login) and a Super Administrator account.
export const STAGING_DEPLOY_PERMISSIONS = [
  { name: 'Workers Scripts Write', scope: 'com.cloudflare.api.account' },
  { name: 'D1 Write', scope: 'com.cloudflare.api.account' },
  { name: 'Workers R2 Storage Write', scope: 'com.cloudflare.api.account' },
  { name: 'Queues Write', scope: 'com.cloudflare.api.account' },
  { name: 'Account Settings Read', scope: 'com.cloudflare.api.account' },
  { name: 'Workers Routes Write', scope: 'com.cloudflare.api.account.zone' },
  { name: 'Zone Settings Read', scope: 'com.cloudflare.api.account.zone' },
];

export async function resolvePermissionGroups({ fetch: fetchImpl, authToken, accountId, wanted }) {
  const groups = await callCloudflareApi(
    fetchImpl, authToken, 'GET', `/accounts/${accountId}/tokens/permission_groups`,
  );
  const available = Array.isArray(groups) ? groups : [];
  return wanted.map((item) => {
    const found = available.find(
      (group) => group?.name === item.name && (group?.scopes ?? []).includes(item.scope),
    );
    if (!found?.id) {
      const names = available.map((group) => group?.name).filter(Boolean).join(', ');
      throw new Error(`permission group not found: ${item.name} (${item.scope}); available: ${names}`);
    }
    return { ...item, id: found.id };
  });
}

export async function findZoneId({ fetch: fetchImpl, authToken, zoneName, zoneId }) {
  if (typeof zoneId === 'string' && zoneId !== '') return zoneId;
  const zones = await callCloudflareApi(
    fetchImpl, authToken, 'GET', `/zones?name=${encodeURIComponent(zoneName)}`,
  );
  const matches = Array.isArray(zones) ? zones : [];
  if (matches.length !== 1 || typeof matches[0]?.id !== 'string') {
    throw new Error(`zone not found by name: ${zoneName}; pass --zone-id`);
  }
  return matches[0].id;
}

export function buildStagingDeployTokenRequest({ name, accountId, zoneId, groups }) {
  const accountGroups = groups.filter((group) => group.scope === 'com.cloudflare.api.account');
  const zoneGroups = groups.filter((group) => group.scope === 'com.cloudflare.api.account.zone');
  return {
    name,
    policies: [
      {
        effect: 'allow',
        permission_groups: accountGroups.map((group) => ({ id: group.id })),
        resources: { [`com.cloudflare.api.account.${accountId}`]: '*' },
      },
      {
        effect: 'allow',
        permission_groups: zoneGroups.map((group) => ({ id: group.id })),
        resources: { [`com.cloudflare.api.account.zone.${zoneId}`]: '*' },
      },
    ],
  };
}

export async function createStagingDeployToken({ fetch: fetchImpl, authToken, accountId, zoneName, zoneId, name }) {
  const groups = await resolvePermissionGroups({
    fetch: fetchImpl,
    authToken,
    accountId,
    wanted: STAGING_DEPLOY_PERMISSIONS,
  });
  const resolvedZoneId = await findZoneId({ fetch: fetchImpl, authToken, zoneName, zoneId });
  const result = await callCloudflareApi(
    fetchImpl, authToken, 'POST', `/accounts/${accountId}/tokens`,
    buildStagingDeployTokenRequest({ name, accountId, zoneId: resolvedZoneId, groups }),
  );
  if (typeof result?.id !== 'string' || typeof result?.value !== 'string') {
    throw new Error('Cloudflare API did not return a token id and value');
  }
  return { id: result.id, value: result.value, zoneId: resolvedZoneId };
}

export async function writeTokenFile(path, token, { force = false } = {}) {
  const output = resolve(path);
  const content = `${JSON.stringify(
    { name: token.name, id: token.id, value: token.value, createdAt: new Date().toISOString() },
    null, 2,
  )}\n`;
  await writeFile(output, content, {
    encoding: 'utf8',
    flag: force ? 'w' : 'wx',
    mode: 0o600,
  });
  await chmod(output, 0o600);
  return output;
}

export async function runCreateCloudflareTokensCli(argv, io = defaultIo()) {
  const options = parseOptions(argv);
  if (options.help) {
    io.stdout(usage());
    return 0;
  }
  const only = options.only;
  if (only !== undefined && only !== 'staging' && only !== 'backup') {
    throw new Error('--only must be staging or backup');
  }
  const keysFile = resolve(options['keys-file'] ?? 'ops/r2-backup-keys.json');
  const stagingTokenFile = resolve(options['staging-token-file'] ?? 'ops/staging-deploy-token.json');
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
  const zoneName = options.zone ?? 'danceylove.net';
  const authToken = await readAuthToken({ env: io.env ?? process.env, home: io.homedir?.() ?? homedir() });
  if (authToken === null) {
    throw new Error('no Cloudflare auth token found: set CLOUDFLARE_API_TOKEN or run npx wrangler login');
  }
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const force = Boolean(options.force);
  if (only !== 'backup') {
    const staging = await createStagingDeployToken({
      fetch: fetchImpl,
      authToken,
      accountId,
      zoneName,
      zoneId: options['zone-id'],
      name: options['staging-name'] ?? 'cf-webmail-staging-deploy',
    });
    const output = await writeTokenFile(
      stagingTokenFile,
      { name: options['staging-name'] ?? 'cf-webmail-staging-deploy', ...staging },
      { force },
    );
    io.stdout(`Staging deploy token created (id ${staging.id})\n`);
    io.stdout(`Token value (paste into the GitHub secret CLOUDFLARE_API_TOKEN): ${staging.value}\n`);
    io.stdout(`Saved to: ${output}\n`);
    io.stdout('After updating the GitHub secret, verify a staging deploy, then revoke the old token.\n');
  }
  if (only !== 'staging') {
    const token = await mintR2BackupToken({
      fetch: fetchImpl,
      authToken,
      accountId,
      bucket,
      name: options['backup-name'] ?? 'cf-webmail-backup-r2-read',
      permission: 'read',
    });
    const keypair = deriveS3Keypair(token.id, token.value);
    const output = await writeKeysFile(keysFile, { accountId, ...keypair }, { force });
    io.stdout(`R2 backup token created for bucket ${bucket} (read)\n`);
    io.stdout(`Access Key ID: ${keypair.accessKeyId}\n`);
    io.stdout(`Keys file written: ${output}\n`);
  }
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
  return `Create the project's Cloudflare tokens in one batch, split by actor\n\n`
    + `  create-cloudflare-tokens [--account ID] [--bucket NAME] [--zone NAME]\n`
    + `    [--zone-id ID] [--keys-file FILE] [--staging-token-file FILE]\n`
    + `    [--manifest FILE] [--staging-name NAME] [--backup-name NAME]\n`
    + `    [--only staging|backup] [--force]\n\n`
    + `  staging: the GitHub Actions token for staging deploys (printed once\n`
    + `    for the GitHub secret and saved locally). backup: the read-only R2\n`
    + `    token for production backup downloads (written to the keys file).\n`
    + `  Account and bucket default to the production manifest. Existing\n`
    + `    output files are refused unless --force is given. Token values are\n`
    + `    printed only for the staging token, which must be pasted into GitHub.\n`;
}
