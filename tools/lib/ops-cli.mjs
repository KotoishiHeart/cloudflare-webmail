import { chmod, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateProvisionManifest } from './ops-manifest.mjs';
import {
  renderProvisionSql,
  renderRetryDeadLetterSql,
  renderRetryOutboundSql,
} from './ops-sql.mjs';

// D1 rejects compound SELECTs with many UNION ALL terms (error 7500,
// "too many terms in compound SELECT"): the previous 16-term UNION ALL
// status query failed on remote D1. A single SELECT with scalar
// subqueries returns the same 16 counts in one row, with no compound
// SELECT at all, so the term limit cannot apply.
export const STATUS_SQL = `
  SELECT
    (SELECT COUNT(*) FROM users) AS users,
    (SELECT COUNT(*) FROM mailboxes) AS mailboxes,
    (SELECT COUNT(*) FROM messages WHERE direction = 'inbound') AS messages_inbound,
    (SELECT COUNT(*) FROM messages WHERE direction = 'outbound') AS messages_outbound,
    (SELECT COUNT(*) FROM outbound_deliveries WHERE status = 'queued') AS outbound_queued,
    (SELECT COUNT(*) FROM outbound_deliveries WHERE status = 'sending') AS outbound_sending,
    (SELECT COUNT(*) FROM outbound_deliveries WHERE status = 'sent') AS outbound_sent,
    (SELECT COUNT(*) FROM outbound_deliveries WHERE status = 'failed') AS outbound_failed,
    (SELECT COUNT(*) FROM inbound_handoffs WHERE status = 'staged') AS inbound_handoff_staged,
    (SELECT COUNT(*) FROM inbound_handoffs WHERE status = 'queue_failed') AS inbound_handoff_queue_failed,
    (SELECT COUNT(*) FROM inbound_handoffs WHERE status = 'dead_letter') AS inbound_handoff_dead_letter,
    (SELECT COUNT(*) FROM inbound_handoffs WHERE status = 'stored' AND staging_deleted = 0) AS inbound_staging_cleanup_pending,
    (SELECT COUNT(*) FROM queue_dead_letters WHERE status = 'pending') AS dead_letter_pending,
    (SELECT COUNT(*) FROM queue_dead_letters WHERE status = 'retry_requested') AS dead_letter_retry_requested,
    (SELECT COUNT(*) FROM queue_dead_letters WHERE status = 'requeued') AS dead_letter_requeued,
    (SELECT COUNT(*) FROM storage_issues WHERE status = 'open') AS storage_issues_open
`;

const STORAGE_ISSUES_SQL = `
  SELECT issue_type, object_key, mailbox_id, message_id, details,
    occurrences, first_seen_at, last_seen_at
  FROM storage_issues
  WHERE status = 'open'
  ORDER BY last_seen_at DESC, issue_type, object_key
  LIMIT 100
`;

export async function runOpsCli(argv, io = defaultIo()) {
  const [command = 'help', ...args] = argv;
  const options = parseOptions(args);
  if (command === 'help' || options.help) {
    io.stdout(usage());
    return 0;
  }
  if (command === 'plan') {
    const manifestPath = required(options, 'manifest');
    const outputPath = required(options, 'output');
    const manifest = validateProvisionManifest(JSON.parse(await readFile(resolve(manifestPath), 'utf8')));
    const output = resolve(outputPath);
    const outputExists = await exists(output);
    if (!options.force && outputExists) throw new Error(`output already exists: ${output}`);
    if (outputExists) await chmod(output, 0o600);
    await writeFile(output, renderProvisionSql(manifest), {
      encoding: 'utf8',
      flag: options.force ? 'w' : 'wx',
      mode: 0o600,
    });
    await chmod(output, 0o600);
    io.stdout(`Provision SQL written: ${output}\n`);
    return 0;
  }
  if (command === 'apply') {
    requireYes(options, command);
    const plan = resolve(required(options, 'plan'));
    await requireTarget(options);
    return runWrangler([
      'd1', 'execute', options.database ?? 'cf-webmail', targetFlag(options),
      '--file', plan, '--config', options.config ?? 'apps/web/wrangler.jsonc',
    ], io);
  }
  if (command === 'migrate') {
    requireYes(options, command);
    await requireTarget(options);
    return runWrangler([
      'd1', 'migrations', 'apply', options.database ?? 'cf-webmail', targetFlag(options),
      '--config', options.config ?? 'apps/web/wrangler.jsonc',
    ], io);
  }
  if (command === 'status') {
    await requireTarget(options);
    return runWrangler([
      'd1', 'execute', options.database ?? 'cf-webmail', targetFlag(options),
      '--command', STATUS_SQL, '--config', options.config ?? 'apps/web/wrangler.jsonc',
    ], io);
  }
  if (command === 'storage-issues') {
    await requireTarget(options);
    return runWrangler([
      'd1', 'execute', options.database ?? 'cf-webmail', targetFlag(options),
      '--command', STORAGE_ISSUES_SQL, '--config', options.config ?? 'apps/web/wrangler.jsonc',
    ], io);
  }
  if (command === 'retry-outbound') {
    requireYes(options, command);
    await requireTarget(options);
    const query = renderRetryOutboundSql(required(options, 'message-id'));
    return runWrangler([
      'd1', 'execute', options.database ?? 'cf-webmail', targetFlag(options),
      '--command', query, '--config', options.config ?? 'apps/web/wrangler.jsonc',
    ], io);
  }
  if (command === 'retry-dead-letter') {
    requireYes(options, command);
    await requireTarget(options);
    const query = renderRetryDeadLetterSql(required(options, 'dead-letter-id'));
    return runWrangler([
      'd1', 'execute', options.database ?? 'cf-webmail', targetFlag(options),
      '--command', query, '--config', options.config ?? 'apps/web/wrangler.jsonc',
    ], io);
  }
  throw new Error(`unknown command: ${command}`);
}

export function parseOptions(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token?.startsWith('--')) throw new Error(`unexpected argument: ${token}`);
    const key = token.slice(2);
    if (['yes', 'local', 'remote', 'force', 'help', 'empty-target', 'system-admin', 'postflight', 'allow-protected'].includes(key)) {
      options[key] = true;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${token} requires a value`);
    options[key] = value;
    index += 1;
  }
  return options;
}

function runWrangler(args, io) {
  const result = io.spawn('npx', ['--no-install', 'wrangler', ...args], {
    cwd: process.cwd(),
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function targetFlag(options) {
  return options.local ? '--local' : '--remote';
}

async function requireTarget(options) {
  if (Boolean(options.local) === Boolean(options.remote)) {
    throw new Error('specify exactly one of --local or --remote');
  }
}

function requireYes(options, command) {
  if (!options.yes) throw new Error(`${command} changes D1; pass --yes after reviewing the command`);
}

function required(options, key) {
  const value = options[key];
  if (typeof value !== 'string' || value === '') throw new Error(`--${key} is required`);
  return value;
}

async function exists(path) {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function defaultIo() {
  return {
    stdout: (value) => process.stdout.write(value),
    spawn: spawnSync,
  };
}

function usage() {
  return `Cloudflare Webmail operations\n\n` +
    `  plan --manifest FILE --output FILE [--force]\n` +
    `  apply --plan FILE (--local|--remote) --yes\n` +
    `  migrate (--local|--remote) --yes\n` +
    `  status (--local|--remote)\n` +
    `  storage-issues (--local|--remote)\n` +
    `  retry-outbound --message-id UUID (--local|--remote) --yes\n\n` +
    `  retry-dead-letter --dead-letter-id SHA256 (--local|--remote) --yes\n\n` +
    `Optional: --database NAME --config FILE\n`;
}
