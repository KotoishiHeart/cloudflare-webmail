import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  R2_PERMISSION_GROUPS,
  buildTokenRequest,
  createAccountToken,
  deriveS3Keypair,
  findPermissionGroup,
  mintR2BackupToken,
  r2BucketResource,
  runCreateR2BackupTokenCli,
} from '../lib/r2-backup-token.mjs';
import { hasEncryptedWranglerAuth, readAuthToken, requireAuthToken, writeKeysFile } from '../lib/r2-token-credentials.mjs';

const ACCOUNT = 'c265f8551645505ac986eae1cb8262a8';
const BUCKET = 'cf-webmail-raw';

describe('R2 backup token creation', () => {
  it('derives the S3 keypair from the token id and value', () => {
    const keypair = deriveS3Keypair('a'.repeat(32), 'cfat_test-value');
    assert.equal(keypair.accessKeyId, 'a'.repeat(32));
    assert.equal(
      keypair.secretAccessKey,
      createHash('sha256').update('cfat_test-value').digest('hex'),
    );
    assert.match(keypair.secretAccessKey, /^[0-9a-f]{64}$/u);
  });

  it('builds a read-only, single-bucket token request', () => {
    const body = buildTokenRequest({ name: 'test', accountId: ACCOUNT, bucket: BUCKET, permission: 'read' });
    assert.equal(body.name, 'test');
    assert.equal(body.policies.length, 1);
    assert.equal(body.policies[0].effect, 'allow');
    assert.deepEqual(body.policies[0].permission_groups, [{ id: R2_PERMISSION_GROUPS.read.id }]);
    assert.deepEqual(body.policies[0].resources, {
      [`com.cloudflare.edge.r2.bucket.${ACCOUNT}_default_${BUCKET}`]: '*',
    });
    assert.equal(r2BucketResource(ACCOUNT, BUCKET), `com.cloudflare.edge.r2.bucket.${ACCOUNT}_default_${BUCKET}`);
  });

  it('builds a read-write request with both permission groups', () => {
    const body = buildTokenRequest({ name: 'test', accountId: ACCOUNT, bucket: BUCKET, permission: 'read-write' });
    assert.deepEqual(body.policies[0].permission_groups, [
      { id: R2_PERMISSION_GROUPS.read.id },
      { id: R2_PERMISSION_GROUPS.write.id },
    ]);
  });

  it('writes the keys file mode 600 and refuses to overwrite without --force', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-r2-token-test-'));
    try {
      const path = join(root, 'r2-backup-keys.json');
      const written = await writeKeysFile(path, {
        accountId: ACCOUNT,
        accessKeyId: 'b'.repeat(32),
        secretAccessKey: 'c'.repeat(64),
      });
      assert.equal(written, path);
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
        accountId: ACCOUNT,
        accessKeyId: 'b'.repeat(32),
        secretAccessKey: 'c'.repeat(64),
      });
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      await assert.rejects(
        writeKeysFile(path, { accountId: ACCOUNT, accessKeyId: 'd'.repeat(32), secretAccessKey: 'e'.repeat(64) }),
        /EEXIST/u,
      );
      await writeKeysFile(path, {
        accountId: ACCOUNT,
        accessKeyId: 'd'.repeat(32),
        secretAccessKey: 'e'.repeat(64),
      }, { force: true });
      assert.equal(JSON.parse(await readFile(path, 'utf8')).accessKeyId, 'd'.repeat(32));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('mints a token and writes the derived keys file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-r2-token-cli-'));
    try {
      const keysFile = join(root, 'keys.json');
      const calls = [];
      const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: { id: 'f'.repeat(32), value: 'cfat_created-value' },
          }),
        };
      };
      const stdout = [];
      const code = await runCreateR2BackupTokenCli(
        ['--account', ACCOUNT, '--bucket', BUCKET, '--keys-file', keysFile],
        {
          fetch: fetchImpl,
          env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
          homedir: () => root,
          stdout: (value) => stdout.push(value),
          log: () => {},
        },
      );
      assert.equal(code, 0);
      assert.equal(calls.length, 1);
      assert.match(calls[0].url, new RegExp(`/accounts/${ACCOUNT}/tokens$`, 'u'));
      assert.equal(calls[0].init.headers.authorization, 'Bearer parent-token');
      const parsed = JSON.parse(await readFile(keysFile, 'utf8'));
      assert.equal(parsed.accountId, ACCOUNT);
      assert.equal(parsed.accessKeyId, 'f'.repeat(32));
      assert.equal(
        parsed.secretAccessKey,
        createHash('sha256').update('cfat_created-value').digest('hex'),
      );
      assert.ok(stdout.join('').includes('f'.repeat(32)));
      assert.ok(!stdout.join('').includes('cfat_created-value'));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retries once with freshly listed permission groups on code 9106', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push(url);
      if (url.endsWith('/tokens/permission_groups')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: [
              { id: 'read-group-id', name: R2_PERMISSION_GROUPS.read.name },
              { id: 'write-group-id', name: R2_PERMISSION_GROUPS.write.name },
            ],
          }),
        };
      }
      if (calls.filter((item) => item.endsWith('/tokens')).length === 1) {
        return {
          ok: false,
          status: 400,
          json: async () => ({
            success: false,
            errors: [{ code: 9106, message: 'Invalid permission groups' }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: { id: 'a'.repeat(32), value: 'cfat_retried-value' },
        }),
      };
    };
    const token = await mintR2BackupToken({
      fetch: fetchImpl,
      authToken: 'parent-token',
      accountId: ACCOUNT,
      bucket: BUCKET,
      name: 'test',
      permission: 'read',
    });
    assert.equal(token.id, 'a'.repeat(32));
    assert.equal(token.value, 'cfat_retried-value');
    assert.equal(calls.length, 3);
  });

  it('surfaces API errors other than 9106 without retrying', async () => {
    const fetchImpl = async () => ({
      ok: false,
      status: 403,
      json: async () => ({
        success: false,
        errors: [{ code: 9109, message: 'Permission denied' }],
      }),
    });
    await assert.rejects(
      createAccountToken({
        fetch: fetchImpl,
        authToken: 'parent-token',
        accountId: ACCOUNT,
        body: buildTokenRequest({ name: 'test', accountId: ACCOUNT, bucket: BUCKET, permission: 'read' }),
      }),
      /9109 Permission denied/u,
    );
  });

  it('finds a permission group by name', () => {
    assert.deepEqual(
      findPermissionGroup([{ id: 'x', name: 'Some Group' }], 'Some Group'),
      { id: 'x', name: 'Some Group' },
    );
    assert.throws(() => findPermissionGroup([], 'Missing'), /not found/u);
  });

  it('reads auth from the environment first, then the wrangler config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-r2-token-auth-'));
    try {
      const configDir = join(root, '.config', '.wrangler', 'config');
      await mkdir(configDir, { recursive: true });
      await writeFile(join(configDir, 'default.toml'), 'oauth_token = "wrangler-oauth-token"\n', 'utf8');
      assert.equal(
        await readAuthToken({ env: { CLOUDFLARE_API_TOKEN: 'env-token' }, home: root }),
        'env-token',
      );
      assert.equal(
        await readAuthToken({ env: {}, home: root }),
        'wrangler-oauth-token',
      );
      assert.equal(await readAuthToken({ env: {}, home: join(root, 'no-such-home') }), null);
      await chmod(join(configDir, 'default.toml'), 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports an encrypted wrangler login instead of a missing token', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cf-webmail-r2-token-enc-'));
    try {
      const configDir = join(root, '.config', '.wrangler', 'config');
      await mkdir(configDir, { recursive: true });
      await writeFile(join(configDir, 'default.enc'), '{"v":1}', 'utf8');
      assert.equal(await hasEncryptedWranglerAuth({ env: {}, home: root }), true);
      assert.equal(await hasEncryptedWranglerAuth({ env: {}, home: join(root, 'no-such-home') }), false);
      await assert.rejects(
        requireAuthToken({ env: {}, home: root }),
        /stored encrypted/u,
      );
      await assert.rejects(
        requireAuthToken({ env: {}, home: join(root, 'no-such-home') }),
        /no Cloudflare auth token found/u,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
