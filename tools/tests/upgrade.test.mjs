import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runUpgradeCli } from '../lib/upgrade-cli.mjs';

let root;

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'cf-webmail-upgrade-test-'));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('backup-through-deploy upgrade', () => {
  it('runs plan, backup, verify, preflight and deploy in order', async () => {
    const fixture = await makeFixture();
    const io = fakeIo();
    const code = await runUpgradeCli([
      '--manifest', fixture.manifest,
      '--secrets-file', fixture.secrets,
      '--stage', fixture.stage,
      '--backup', fixture.backup,
      '--yes',
    ], io);
    assert.equal(code, 0);
    assert.deepEqual(io.calls.map((call) => stepOf(call)), [
      'plan', 'backup create', 'backup verify', 'deploy verify', 'preflight', 'deploy',
    ]);
    const create = io.calls[1];
    assert.ok(create.includes('--database'));
    assert.equal(create[create.indexOf('--database') + 1], 'cf-webmail-staging');
    assert.equal(create[create.indexOf('--bucket') + 1], 'cf-webmail-staging-raw');
    assert.equal(
      create[create.indexOf('--config') + 1],
      join(fixture.stage, 'configs', 'web.wrangler.json'),
    );
    assert.equal(create.includes('--s3-keys'), false);
    const deploy = io.calls[5];
    assert.equal(deploy[deploy.indexOf('--backup') + 1], fixture.backup);
    assert.ok(deploy.includes('--yes'));
    assert.ok(io.logs.some((line) => line.includes('postflight skipped')));
    // The stage is rebuilt and the backup manifest is refreshed in place.
    await assert.rejects(readFile(join(fixture.stage, 'marker.txt'), 'utf8'), /ENOENT/u);
    await assert.rejects(readFile(join(fixture.backup, 'manifest.json'), 'utf8'), /ENOENT/u);
    assert.equal(await readFile(join(fixture.backup, 'd1.sql'), 'utf8'), 'stale export reused');
  });

  it('runs postflight last when requested and passes S3 keys to backup create', async () => {
    const fixture = await makeFixture();
    const io = fakeIo();
    const code = await runUpgradeCli([
      '--manifest', fixture.manifest,
      '--secrets-file', fixture.secrets,
      '--stage', fixture.stage,
      '--backup', fixture.backup,
      '--s3-keys', fixture.keys,
      '--postflight',
      '--yes',
    ], io);
    assert.equal(code, 0);
    assert.deepEqual(io.calls.map((call) => stepOf(call)), [
      'plan', 'backup create', 'backup verify', 'deploy verify', 'preflight', 'deploy', 'postflight',
    ]);
    const create = io.calls[1];
    assert.equal(create[create.indexOf('--s3-keys') + 1], fixture.keys);
  });

  it('stops at the first failing step and runs nothing after it', async () => {
    const fixture = await makeFixture();
    const io = fakeIo((args) => (args.includes('create') ? 1 : 0));
    await assert.rejects(
      runUpgradeCli([
        '--manifest', fixture.manifest,
        '--secrets-file', fixture.secrets,
        '--stage', fixture.stage,
        '--backup', fixture.backup,
        '--yes',
      ], io),
      /upgrade stopped at backup create \(exit 1\)/u,
    );
    assert.deepEqual(io.calls.map((call) => stepOf(call)), ['plan', 'backup create']);
  });

  it('requires --yes, a manifest with D1 and R2 names, and safe directories', async () => {
    const fixture = await makeFixture();
    const io = fakeIo();
    await assert.rejects(
      runUpgradeCli([
        '--manifest', fixture.manifest,
        '--secrets-file', fixture.secrets,
        '--stage', fixture.stage,
        '--backup', fixture.backup,
      ], io),
      /pass --yes/u,
    );
    assert.equal(io.calls.length, 0);
    const badManifest = join(root, 'bad-manifest.json');
    await writeFile(badManifest, JSON.stringify({ resources: {} }), 'utf8');
    await assert.rejects(
      runUpgradeCli([
        '--manifest', badManifest,
        '--secrets-file', fixture.secrets,
        '--stage', fixture.stage,
        '--backup', fixture.backup,
        '--yes',
      ], io),
      /resources\.d1\.name/u,
    );
    assert.equal(io.calls.length, 0);
    await assert.rejects(
      runUpgradeCli([
        '--manifest', fixture.manifest,
        '--secrets-file', fixture.secrets,
        '--stage', '/',
        '--backup', fixture.backup,
        '--yes',
      ], io),
      /must not point at \//u,
    );
    assert.equal(io.calls.length, 0);
  });

  it('prints usage for --help without running anything', async () => {
    const io = fakeIo();
    const code = await runUpgradeCli(['--help'], io);
    assert.equal(code, 0);
    assert.match(io.out.join(''), /backup through deploy/u);
    assert.equal(io.calls.length, 0);
  });
});

async function makeFixture() {
  const dir = await mkdtemp(join(root, 'case-'));
  const manifest = join(dir, 'manifest.json');
  await writeFile(manifest, JSON.stringify({
    resources: {
      d1: { name: 'cf-webmail-staging', id: 'ecd30533-eec7-4ee3-b39e-d6b056775832' },
      r2: { bucket: 'cf-webmail-staging-raw' },
    },
  }), 'utf8');
  const secrets = join(dir, 'secrets.json');
  await writeFile(secrets, JSON.stringify({ SMTP2GO_API_KEY: 'test' }), 'utf8');
  const keys = join(dir, 'keys.json');
  await writeFile(keys, JSON.stringify({ accountId: 'x' }), 'utf8');
  const stage = join(dir, 'stage');
  await mkdir(stage, { recursive: true });
  await writeFile(join(stage, 'marker.txt'), 'previous stage', 'utf8');
  const backup = join(dir, 'backup');
  await mkdir(backup, { recursive: true });
  await writeFile(join(backup, 'manifest.json'), JSON.stringify({ kind: 'old' }), 'utf8');
  await writeFile(join(backup, 'd1.sql'), 'stale export reused', 'utf8');
  return { manifest, secrets, keys, stage, backup };
}

function fakeIo(failWith) {
  const calls = [];
  const out = [];
  const logLines = [];
  return {
    calls,
    out,
    logs: logLines,
    stdout(value) { out.push(value); },
    log(value) { logLines.push(value); },
    spawn(_command, args) {
      calls.push(args);
      return { status: failWith?.(args) ?? 0 };
    },
  };
}

function stepOf(args) {
  // args are ['run', '<tool>', '--', '<command>', ...].
  if (args[1] === 'backup' && args[3] === 'create') return 'backup create';
  if (args[1] === 'backup' && args[3] === 'verify') return 'backup verify';
  if (args[1] === 'deploy' && args[3] === 'verify') return 'deploy verify';
  return args[3];
}
