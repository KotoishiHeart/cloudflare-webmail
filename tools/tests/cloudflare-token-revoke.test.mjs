import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  revokeAccountToken,
  runRevokeCloudflareTokensCli,
} from '../lib/cloudflare-token-revoke.mjs';

const ACCOUNT = 'c265f8551645505ac986eae1cb8262a8';
const STARTER_SETUP = { id: '1d0583527bc68742f05c23e057a97329', name: 'cf-webmail-starter-setup', status: 'active' };
const STARTER_R2 = { id: '864472a4d67d57320bf35cf1d9091df4', name: 'cf-webmail-starter R2 S3 x', status: 'active' };
const STAGING = { id: 'ca7af8bfac26e2b6dea694bfd1b411cb', name: 'cf-webmail-staging-deploy', status: 'active' };

function fakeFetchForRevoke({ remainingAfter = [] } = {}) {
  const calls = [];
  let deleted = new Set();
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET' });
    if ((init?.method ?? 'GET') === 'DELETE') {
      const id = url.split('/').pop();
      deleted.add(id);
      return { ok: true, json: async () => ({ success: true, result: { id } }) };
    }
    const base = [STARTER_SETUP, STARTER_R2, STAGING].filter((token) => !deleted.has(token.id));
    const result = deleted.size > 0 ? [...base, ...remainingAfter] : base;
    return { ok: true, json: async () => ({ success: true, result }) };
  };
  return { calls, fetchImpl, deleted };
}

describe('Cloudflare token revocation', () => {
  it('revokes tokens by id and verifies they are gone', async () => {
    const { calls, fetchImpl } = fakeFetchForRevoke();
    const stdout = [];
    const code = await runRevokeCloudflareTokensCli(
      ['--account', ACCOUNT, '--token-id', `${STARTER_SETUP.id},${STARTER_R2.id}`, '--yes'],
      {
        fetch: fetchImpl,
        env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
        homedir: () => '/nonexistent',
        stdout: (value) => stdout.push(value),
        log: () => {},
      },
    );
    assert.equal(code, 0);
    assert.equal(calls.filter((call) => call.method === 'DELETE').length, 2);
    assert.ok(stdout.join('').includes('Revoked 2 token(s).'));
  });

  it('revokes a token by exact name', async () => {
    const { fetchImpl } = fakeFetchForRevoke();
    const stdout = [];
    const code = await runRevokeCloudflareTokensCli(
      ['--account', ACCOUNT, '--name', STARTER_SETUP.name, '--yes'],
      {
        fetch: fetchImpl,
        env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
        homedir: () => '/nonexistent',
        stdout: (value) => stdout.push(value),
        log: () => {},
      },
    );
    assert.equal(code, 0);
    assert.ok(stdout.join('').includes(STARTER_SETUP.name));
  });

  it('refuses to revoke without --yes and refuses protected tokens', async () => {
    const { fetchImpl } = fakeFetchForRevoke();
    const io = {
      fetch: fetchImpl,
      env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
      homedir: () => '/nonexistent',
      stdout: () => {},
      log: () => {},
    };
    await assert.rejects(
      runRevokeCloudflareTokensCli(['--account', ACCOUNT, '--token-id', STARTER_SETUP.id], io),
      /pass --yes/u,
    );
    await assert.rejects(
      runRevokeCloudflareTokensCli(['--account', ACCOUNT, '--token-id', STAGING.id, '--yes'], io),
      /refusing to revoke a protected token/u,
    );
    const code = await runRevokeCloudflareTokensCli(
      ['--account', ACCOUNT, '--token-id', STAGING.id, '--yes', '--allow-protected'],
      io,
    );
    assert.equal(code, 0);
  });

  it('reports tokens that are still present after revoke', async () => {
    const { fetchImpl } = fakeFetchForRevoke({ remainingAfter: [STARTER_SETUP] });
    await assert.rejects(
      runRevokeCloudflareTokensCli(
        ['--account', ACCOUNT, '--token-id', STARTER_SETUP.id, '--yes'],
        {
          fetch: fetchImpl,
          env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
          homedir: () => '/nonexistent',
          stdout: () => {},
          log: () => {},
        },
      ),
      /still present/u,
    );
  });

  it('deletes a token through the API', async () => {
    const fetchImpl = async (url, init) => {
      assert.equal(init.method, 'DELETE');
      assert.match(url, new RegExp(`/accounts/${ACCOUNT}/tokens/${STARTER_SETUP.id}$`, 'u'));
      return { ok: true, json: async () => ({ success: true, result: { id: STARTER_SETUP.id } }) };
    };
    const result = await revokeAccountToken({
      fetch: fetchImpl,
      authToken: 'parent-token',
      accountId: ACCOUNT,
      tokenId: STARTER_SETUP.id,
    });
    assert.equal(result.id, STARTER_SETUP.id);
  });
});
