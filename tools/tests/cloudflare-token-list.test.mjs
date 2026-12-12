import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  listAccountTokens,
  runListCloudflareTokensCli,
  summarizeToken,
} from '../lib/cloudflare-token-list.mjs';

const ACCOUNT = 'c265f8551645505ac986eae1cb8262a8';

describe('Cloudflare token listing', () => {
  it('summarizes a token with its permission names', () => {
    const summary = summarizeToken({
      id: 'a'.repeat(32),
      name: 'cf-webmail-staging-deploy',
      status: 'active',
      issued_on: '2026-12-12T00:00:00Z',
      expires_on: null,
      policies: [
        { permission_groups: [{ name: 'Workers Scripts Write' }, { name: 'D1 Write' }] },
        { permission_groups: [{ name: 'Workers Routes Write' }] },
      ],
    });
    assert.equal(summary.id, 'a'.repeat(32));
    assert.equal(summary.name, 'cf-webmail-staging-deploy');
    assert.equal(summary.status, 'active');
    assert.equal(summary.expiresOn, '');
    assert.deepEqual(summary.permissions, ['Workers Scripts Write', 'D1 Write', 'Workers Routes Write']);
  });

  it('lists account tokens and prints one line per token', async () => {
    const fetchImpl = async (url, init) => {
      assert.match(url, new RegExp(`/accounts/${ACCOUNT}/tokens`, 'u'));
      assert.equal(init.headers.authorization, 'Bearer parent-token');
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: [
            { id: 'a'.repeat(32), name: 'staging', status: 'active', issued_on: '2026-12-12', policies: [] },
            { id: 'b'.repeat(32), name: 'old', status: 'active', issued_on: '2026-12-07', policies: [] },
          ],
        }),
      };
    };
    const tokens = await listAccountTokens({ fetch: fetchImpl, authToken: 'parent-token', accountId: ACCOUNT });
    assert.equal(tokens.length, 2);
    const stdout = [];
    const code = await runListCloudflareTokensCli(
      ['--account', ACCOUNT],
      {
        fetch: fetchImpl,
        env: { CLOUDFLARE_API_TOKEN: 'parent-token' },
        homedir: () => '/nonexistent',
        stdout: (value) => stdout.push(value),
        log: () => {},
      },
    );
    assert.equal(code, 0);
    const text = stdout.join('');
    assert.ok(text.includes('Account API tokens: 2'));
    assert.ok(text.includes('staging'));
    assert.ok(text.includes('old'));
  });

  it('refuses to list without the parent token', async () => {
    await assert.rejects(
      runListCloudflareTokensCli(['--account', ACCOUNT], {
        fetch: async () => { throw new Error('must not be called'); },
        env: {},
        homedir: () => '/nonexistent',
        stdout: () => {},
        log: () => {},
      }),
      /set CLOUDFLARE_API_TOKEN/u,
    );
  });
});
