#!/usr/bin/env node
import { runCreateR2BackupTokenCli } from './lib/r2-backup-token.mjs';

try {
  process.exitCode = await runCreateR2BackupTokenCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`create-r2-backup-token: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
