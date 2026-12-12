#!/usr/bin/env node
import { runListCloudflareTokensCli } from './lib/cloudflare-token-list.mjs';

try {
  process.exitCode = await runListCloudflareTokensCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`list-cloudflare-tokens: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
