#!/usr/bin/env node
import { runUpgradeCli } from './lib/upgrade-cli.mjs';

try {
  process.exitCode = await runUpgradeCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`upgrade: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
