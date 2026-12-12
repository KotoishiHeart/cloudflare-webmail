#!/usr/bin/env node
import { runRevokeCloudflareTokensCli } from './lib/cloudflare-token-revoke.mjs';

try {
  process.exitCode = await runRevokeCloudflareTokensCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`revoke-cloudflare-tokens: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
