import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STAGING_DEPLOY_PERMISSIONS,
  buildStagingDeployTokenRequest,
  createStagingDeployToken,
  findZoneId,
  resolvePermissionGroups,
  runCreateCloudflareTokensCli,
  writeTokenFile,
} from '../lib/cloudflare-tokens.mjs';
import { R2_PERMISSION_GROUPS } from '../lib/r2-backup-token.mjs';

const ACCOUNT = 'c265f8551645505ac986eae1cb8262a8';
const BUCKET = 'cf-webmail-raw';
const ZONE_ID = 'zone-id-1234567890abcdef1234567890ab';

function permissionGroupsResponse() {
  return {
    success: true,
    result: [
      ...STAGING_DEPLOY_PERMISSIONS.map((item, index) => ({
        id: `group-${index}`,
        name: item.name,
        scopes: [item.scope],
        is_selectable: true,
      })),
      { id: R2_PERMISSION_GROUPS.read.id, name: R2_PERMISSION_GROUPS.read.name, scopes: ['com.cloudflare.edge.r2.bucket'], is_selectable: true },
    ],
  };
}

function fakeFetchForBatch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/tokens/permission_groups')) {
      return { ok: true, json: async () => permissionGroupsResponse() };
    }
    if (url.includes('/zones?')) {
      return { ok: true, json: async () => ({ success: true, result: [{ id: ZONE_ID, name: 'danceylove.net' }] }) };
    }
    if (url.endsWith('/tokens')) {
      const body = JSON.parse(init.body);
      if (body.policies.length === 2) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'a'.repeat(32), value: 'cfat_staging-value' } }) };
      }
      return { ok: true, json: async () => ({ success: true, result: { id: 'b'.repeat(32), value: 'cfat_backup-value' } }) };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return { calls, fetchImpl };
}

describe('Cloudflare token batch creation', () => {
  it('builds a two-policy staging deploy token request', () => {
    const groups = STAGING_DEPLOY_PERMISSIONS.map((item, index) => ({ ...item, id: `group-${index}` }));
    const body = buildStagingDeployTokenRequest({ name: 'staging', accountId: ACCOUNT, zoneId: ZONE_ID, groups });
    assert.equal(body.name, 'staging');
    assert.equal(body.policies.length, 2);
    assert.deepEqual(body.policies[0].resources, { [`com.cloudflare.api.account.${ACCOUNT}`]: '*' });
    assert.deepEqual(body.policies[1].resources, { [`com.cloudflare.api.account.zone.${ZONE_ID}`]: '*' });
    assert.equal(body.policies[0].permission_groups.length, 5);
    assert.equal(body.policies[1].permission_groups.length, 2);
    assert.ok(body.policies[0].permission_groups.every((group) => group.id.startsWith('group-')));
  });

  it('resolves permission groups by exact name and scope', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => permissionGroupsResponse() });
    const resolved = await resolvePermissionGroups({
      fetch: fetchImpl,
      authToken: 'parent',
      accountId: ACCOUNT,
      wanted: STAGING_DEPLOY_PERMISSIONS,
    });
    assert.equal(resolved.length, STAGING_DEPLOY_PERMISSIONS.length);
    assert.deepEqual(
      resolved.map((item) => item.id),
      STAGING_DEPLOY_PERMISSIONS.map((_, index) => `group-${index}`),
    );
  });

  it('reports a missing permission group with the available names', async () => {
    const fetchImpl = async () => ({ ok: true, json: async () => permissionGroupsResponse() });
    await assert.rejects(
      resolvePermissionGroups({
        fetch: fetchImpl,
        authToken: 'parent',
        accountId: ACCOUNT,
        wanted: [{ name: 'No Such Group', scope: 'com.cloudflare.api.account' }],
      }),
      /No Such Group/u,
    );
  });

  it('finds a zone id by name and accepts an explicit id', async () => {
    const fetchImpl = async (url) => {
      assert.match(url, /\/zones\?name=danceylove\.net/u);
      return { ok: true, json: async () => ({ success: true, result: [{ id: ZONE_ID, name: 'danceylove.net' }] }) };
    };
    assert.equal(await findZoneId({ fetch: fetchImpl, authToken: 'parent', zoneName: 'danceylove.net' }), ZONE_ID);
    assert.equal(await findZoneId({ fetch: fetchImpl, authToken: 'parent', zoneName: 'danceylove.net', zoneId: 'explicit' }), 'explicit');
    const empty = async () => ({ ok: true, json: async () => ({ success: true, result: [] }) });
    await assert.rejects(
      findZoneId({ fetch: empty, authToken: 'parent', zoneName: 'missing.example' }),
      /zone not found/u,
    );
  });

  it('creates the staging deploy token with resolved groups and zone', async () => {
    const { fetchImpl } = fakeFetchForBatch();
    const token = await createStagingDeployToken({
      fetch: fetchImpl,
      authToken: 'parent',
      accountId: ACCOUNT,
      zoneName: 'danceylove.net',
      name: 'staging',
    });
    assert.equal(token.id, 'a'.repeat(32));
    assert.equal(token.value, 'cfat_staging-value');
    assert.equal(token.zoneId, ZONE_ID);
  });

  it('writes the token file mode 600 and refuses to overwrite without --force', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-tokens-test-'));
    try {
      const path = join(root, 'token.json');
      await writeTokenFile(path, { name: 't', id: 'a'.repeat(32), value: 'cfat_x' });
      const parsed = JSON.parse(await readFile(path, 'utf8'));
      assert.equal(parsed.value, 'cfat_x');
      assert.equal(parsed.id, 'a'.repeat(32));
      await assert.rejects(writeTokenFile(path, { name: 't', id: 'b'.repeat(32), value: 'cfat_y' }), /EEXIST/u);
      await writeTokenFile(path, { name: 't', id: 'b'.repeat(32), value: 'cfat_y' }, { force: true });
      assert.equal(JSON.parse(await readFile(path, 'utf8')).value, 'cfat_y');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('creates both tokens in one batch run', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-tokens-batch-'));
    try {
      const stagingFile = join(root, 'staging.json');
      const keysFile = join(root, 'keys.json');
      const { calls, fetchImpl } = fakeFetchForBatch();
      const stdout = [];
      const code = await runCreateCloudflareTokensCli(
        ['--account', ACCOUNT, '--bucket', BUCKET, '--staging-token-file', stagingFile, '--keys-file', keysFile],
        {
          fetch: fetchImpl,
          env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
          homedir: () => root,
          stdout: (value) => stdout.push(value),
          log: () => {},
        },
      );
      assert.equal(code, 0);
      assert.equal(JSON.parse(await readFile(stagingFile, 'utf8')).value, 'cfat_staging-value');
      const keys = JSON.parse(await readFile(keysFile, 'utf8'));
      assert.equal(keys.accountId, ACCOUNT);
      assert.equal(keys.accessKeyId, 'b'.repeat(32));
      assert.equal(keys.secretAccessKey, createHash('sha256').update('cfat_backup-value').digest('hex'));
      const text = stdout.join('');
      assert.ok(text.includes('cfat_staging-value'));
      assert.ok(!text.includes('cfat_backup-value'));
      assert.ok(calls.some((call) => call.url.endsWith('/tokens/permission_groups')));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('creates only the requested token with --only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-tokens-only-'));
    try {
      const stagingFile = join(root, 'staging.json');
      const keysFile = join(root, 'keys.json');
      const { fetchImpl } = fakeFetchForBatch();
      const stdout = [];
      await runCreateCloudflareTokensCli(
        ['--account', ACCOUNT, '--bucket', BUCKET, '--staging-token-file', stagingFile, '--keys-file', keysFile, '--only', 'backup'],
        {
          fetch: fetchImpl,
          env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
          homedir: () => root,
          stdout: (value) => stdout.push(value),
          log: () => {},
        },
      );
      await assert.rejects(readFile(stagingFile, 'utf8'));
      assert.equal(JSON.parse(await readFile(keysFile, 'utf8')).accessKeyId, 'b'.repeat(32));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
