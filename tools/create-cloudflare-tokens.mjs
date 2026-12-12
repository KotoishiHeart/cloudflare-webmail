#!/usr/bin/env node
import { runCreateCloudflareTokensCli } from './lib/cloudflare-tokens.mjs';

try {
  process.exitCode = await runCreateCloudflareTokensCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`create-cloudflare-tokens: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
