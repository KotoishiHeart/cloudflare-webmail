import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseOptions } from './ops-cli.mjs';
import { callCloudflareApi } from './r2-backup-token.mjs';

// List the account's API tokens so the user can audit them and revoke
// the ones that are no longer needed. Listing needs a parent token
// with Account API Tokens Read (the wrangler login cannot list
// tokens). This tool only lists; revoking is a separate, deliberate
// step in the dashboard (or via the API) after the user decides.
//
// The output shows each token's id, name, status, issued date and
// expiry, and a short permission summary, so the user can match it
// against the tokens that must stay: the staging-deploy token, the
// parent token used to create tokens, and the R2 backup token.
export async function listAccountTokens({ fetch: fetchImpl, authToken, accountId }) {
  const result = await callCloudflareApi(
    fetchImpl, authToken, 'GET', `/accounts/${accountId}/tokens?per_page=100`,
  );
  return Array.isArray(result) ? result : [];
}

export function summarizeToken(token) {
  const policies = Array.isArray(token?.policies) ? token.policies : [];
  const permissions = policies.flatMap((policy) => {
    const groups = Array.isArray(policy?.permission_groups) ? policy.permission_groups : [];
    return groups.map((group) => group?.name ?? group?.id ?? 'unknown');
  });
  return {
    id: token?.id ?? '',
    name: token?.name ?? '',
    status: token?.status ?? '',
    issuedOn: token?.issued_on ?? '',
    expiresOn: token?.expires_on ?? '',
    permissions: [...new Set(permissions)],
  };
}

export async function runListCloudflareTokensCli(argv, io = defaultIo()) {
  const options = parseOptions(argv);
  if (options.help) {
    io.stdout(usage());
    return 0;
  }
  const parentToken = io.env?.CLOUDFLARE_API_TOKEN;
  if (typeof parentToken !== 'string' || parentToken === '') {
    throw new Error(
      'set CLOUDFLARE_API_TOKEN to the parent token (Account API Tokens Read) to list tokens; '
      + 'the wrangler login cannot list them',
    );
  }
  let accountId = options.account;
  if (accountId === undefined) {
    const manifestPath = resolve(options.manifest ?? 'ops/deployment.production.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    accountId = manifest?.accountId;
  }
  if (typeof accountId !== 'string' || accountId === '') {
    throw new Error('account id is required: pass --account or a manifest with accountId');
  }
  const tokens = await listAccountTokens({
    fetch: io.fetch ?? globalThis.fetch,
    authToken: parentToken,
    accountId,
  });
  const summaries = tokens.map(summarizeToken);
  io.stdout(`Account API tokens: ${summaries.length}\n`);
  for (const item of summaries) {
    io.stdout(`\n- ${item.name} (${item.id})\n`);
    io.stdout(`  status: ${item.status || 'unknown'}; issued: ${item.issuedOn || 'unknown'}; expires: ${item.expiresOn || 'never'}\n`);
    io.stdout(`  permissions: ${item.permissions.length > 0 ? item.permissions.join(', ') : 'none listed'}\n`);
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
  return `List the account API tokens for audit\n\n`
    + `  list-cloudflare-tokens [--account ID] [--manifest FILE]\n\n`
    + `  Needs CLOUDFLARE_API_TOKEN set to a parent token with Account\n`
    + `  API Tokens Read. Account defaults to the production manifest.\n`
    + `  This only lists; revoke unneeded tokens in the dashboard after\n`
    + `  deciding which ones must stay.\n`;
}
