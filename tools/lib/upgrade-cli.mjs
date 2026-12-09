import { spawnSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseOptions } from './ops-cli.mjs';

// Backup through deploy in one command: plan, back up, verify the backup,
// preflight, then deploy. The backup runs before preflight because a
// production backup is slow and preflight expires after one hour; the
// deploy itself still verifies the backup again before touching Workers.
// Every step stops the chain on failure, so a failed backup never leads
// to a deploy and a failed preflight never leads to a deploy.
export async function runUpgradeCli(argv, io = defaultIo()) {
  const options = parseOptions(argv);
  if (options.help) {
    io.stdout(usage());
    return 0;
  }
  const manifest = required(options, 'manifest');
  const secretsFile = required(options, 'secrets-file');
  const stage = required(options, 'stage');
  const backup = required(options, 'backup');
  if (!options.yes) {
    throw new Error('upgrade changes remote D1 and Workers; pass --yes after verification');
  }
  const input = JSON.parse(await readFile(resolve(manifest), 'utf8'));
  const database = input?.resources?.d1?.name;
  const bucket = input?.resources?.r2?.bucket;
  if (typeof database !== 'string' || database === '') {
    throw new Error('manifest resources.d1.name is required');
  }
  if (typeof bucket !== 'string' || bucket === '') {
    throw new Error('manifest resources.r2.bucket is required');
  }
  const stagePath = resolve(stage);
  const backupPath = resolve(backup);
  assertSafeDir(stagePath, '--stage');
  assertSafeDir(backupPath, '--backup');
  // The stage is generated output: rebuilding it here makes the command
  // work even when a previous stage recorded another checkout.
  io.log(`upgrade: rebuilding the stage at ${stagePath}\n`);
  await rm(stagePath, { recursive: true, force: true });
  runStep(io, 'plan', ['run', 'deploy', '--', 'plan', '--manifest', manifest, '--stage', stage]);
  // Refresh the backup in place, only after plan succeeded so a failed
  // plan leaves the previous backup manifest intact. The manifest is
  // removed so create runs again, while d1.sql, references and
  // already-saved objects are reused; a backup for a different target
  // is still refused by create itself.
  io.log(`upgrade: refreshing the backup at ${backupPath}\n`);
  await rm(join(backupPath, 'manifest.json'), { force: true });
  const stageConfig = join(stagePath, 'configs', 'web.wrangler.json');
  const backupArgs = [
    'create', '--output', backupPath, '--remote',
    '--database', database, '--bucket', bucket, '--config', stageConfig,
  ];
  if (options['s3-keys']) backupArgs.push('--s3-keys', options['s3-keys']);
  runStep(io, 'backup create', ['run', 'backup', '--', ...backupArgs]);
  runStep(io, 'backup verify', ['run', 'backup', '--', 'verify', '--backup', backupPath]);
  runStep(io, 'deploy verify', ['run', 'deploy', '--', 'verify', '--stage', stage]);
  runStep(io, 'preflight', ['run', 'deploy', '--', 'preflight', '--stage', stage]);
  runStep(io, 'deploy', [
    'run', 'deploy', '--', 'deploy', '--stage', stage,
    '--secrets-file', secretsFile, '--backup', backupPath, '--yes',
  ]);
  if (options.postflight) {
    runStep(io, 'postflight', ['run', 'deploy', '--', 'postflight', '--stage', stage]);
  } else {
    io.log('upgrade: postflight skipped (pass --postflight to run it; it needs CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET)\n');
  }
  io.stdout(`${JSON.stringify({ upgraded: true, manifest, stage, backup: backupPath }, null, 2)}\n`);
  return 0;
}

function runStep(io, step, args) {
  io.log(`upgrade: ${step}\n`);
  const result = io.spawn('npm', args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if ((result.status ?? 1) !== 0) {
    throw new Error(`upgrade stopped at ${step} (exit ${result.status ?? 1})`);
  }
}

function assertSafeDir(path, flag) {
  if (path === '/' || path === homedir() || path === process.cwd()) {
    throw new Error(`${flag} must not point at ${path}`);
  }
}

function required(options, key) {
  const value = options[key];
  if (typeof value !== 'string' || value === '') throw new Error(`--${key} is required`);
  return value;
}

function defaultIo() {
  return {
    stdout: (value) => process.stdout.write(value),
    log: (value) => process.stderr.write(value),
    spawn: spawnSync,
  };
}

function usage() {
  return `Cloudflare Webmail upgrade: backup through deploy in one command\n\n` +
    `  upgrade --manifest FILE --secrets-file FILE --stage DIR --backup DIR --yes\n` +
    `    [--s3-keys FILE] [--postflight]\n\n` +
    `Steps, stopping at the first failure:\n` +
    `  plan -> backup create -> backup verify -> deploy verify -> preflight\n` +
    `  -> deploy -> postflight (only with --postflight)\n\n` +
    `Notes:\n` +
    `  The stage directory is rebuilt (it is generated output). The backup\n` +
    `  directory is refreshed in place: its manifest is removed so create\n` +
    `  runs again, while d1.sql, references and already-saved objects are\n` +
    `  reused; a backup for a different target is still refused.\n` +
    `  The backup runs before preflight because a production backup is slow\n` +
    `  and preflight expires after one hour.\n` +
    `  Postflight needs CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET in\n` +
    `  the environment; without --postflight it is skipped.\n`;
}
