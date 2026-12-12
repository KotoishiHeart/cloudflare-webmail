import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parseOptions } from './ops-cli.mjs';
import { callCloudflareApi } from './r2-backup-token.mjs';
import { listAccountTokens } from './cloudflare-token-list.mjs';

// Revoke account API tokens by id or exact name. Deleting a token is
// irreversible, so this requires --yes, prints every token it is
// about to delete (name and id), and refuses the tokens the project
// currently depends on (the staging-deploy and backup R2 tokens)
// unless --allow-protected is given. It verifies afterwards by
// listing again and reporting any token that is still present.
//
// Auth is CLOUDFLARE_API_TOKEN (a parent token with Account API
// Tokens Write). The wrangler login cannot revoke tokens.
const PROTECTED_NAMES = new Set([
  'cf-webmail-staging-deploy',
  'cf-webmail-backup-r2-read',
]);

export async function revokeAccountToken({ fetch: fetchImpl, authToken, accountId, tokenId }) {
  const result = await callCloudflareApi(
    fetchImpl, authToken, 'DELETE', `/accounts/${accountId}/tokens/${tokenId}`,
  );
  return result;
}

export async function runRevokeCloudflareTokensCli(argv, io = defaultIo()) {
  const options = parseOptions(argv);
  if (options.help) {
    io.stdout(usage());
    return 0;
  }
  if (!options.yes) {
    throw new Error('revoking tokens is irreversible; pass --yes after verification');
  }
  const parentToken = io.env?.CLOUDFLARE_API_TOKEN;
  if (typeof parentToken !== 'string' || parentToken === '') {
    throw new Error('set CLOUDFLARE_API_TOKEN to the parent token (Account API Tokens Write) to revoke tokens');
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
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const tokens = await listAccountTokens({ fetch: fetchImpl, authToken: parentToken, accountId });
  const byId = new Map(tokens.map((token) => [token?.id, token]));
  const byName = new Map(tokens.map((token) => [token?.name, token]));
  const wantedIds = collectOption(options, 'token-id');
  const wantedNames = collectOption(options, 'name');
  if (wantedIds.length === 0 && wantedNames.length === 0) {
    throw new Error('pass --token-id or --name for each token to revoke');
  }
  const targets = [];
  for (const id of wantedIds) {
    const token = byId.get(id);
    if (!token) throw new Error(`token not found by id: ${id}`);
    targets.push(token);
  }
  for (const name of wantedNames) {
    const token = byName.get(name);
    if (!token) throw new Error(`token not found by name: ${name}`);
    targets.push(token);
  }
  const unique = [...new Map(targets.map((token) => [token.id, token])).values()];
  for (const token of unique) {
    if (PROTECTED_NAMES.has(token?.name) && !options['allow-protected']) {
      throw new Error(`refusing to revoke a protected token: ${token.name} (${token.id}); pass --allow-protected to override`);
    }
  }
  for (const token of unique) {
    io.stdout(`Revoking ${token.name} (${token.id})\n`);
    await revokeAccountToken({ fetch: fetchImpl, authToken: parentToken, accountId, tokenId: token.id });
  }
  const remaining = await listAccountTokens({ fetch: fetchImpl, authToken: parentToken, accountId });
  const stillPresent = unique.filter((token) => remaining.some((item) => item?.id === token.id));
  if (stillPresent.length > 0) {
    throw new Error(`tokens still present after revoke: ${stillPresent.map((token) => token.id).join(', ')}`);
  }
  io.stdout(`Revoked ${unique.length} token(s).\n`);
  return 0;
}

function collectOption(options, key) {
  const value = options[key];
  if (value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((item) => String(item).split(',').map((part) => part.trim()).filter(Boolean));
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
  return `Revoke account API tokens by id or exact name\n\n`
    + `  revoke-cloudflare-tokens --token-id ID [--token-id ID] [--name NAME]\n`
    + `    [--account ID] [--manifest FILE] [--allow-protected] --yes\n\n`
    + `  Needs CLOUDFLARE_API_TOKEN set to a parent token with Account\n`
    + `  API Tokens Write. Lists the tokens first, prints each one it is\n`
    + `  about to delete, then verifies by listing again. The staging\n`
    + `  deploy and backup R2 tokens are protected unless --allow-protected\n`
    + `  is given. Revoking is irreversible.\n`;
}
