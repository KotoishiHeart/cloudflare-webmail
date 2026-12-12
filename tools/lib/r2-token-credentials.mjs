import { chmod, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Local credential handling for the R2 backup token: where the
// Cloudflare auth token comes from, and how the derived S3 keys file
// is written. The token value itself is never printed or stored
// anywhere except the keys file (mode 600).
export async function readAuthToken({ env = process.env, home = homedir() } = {}) {
  if (typeof env?.CLOUDFLARE_API_TOKEN === 'string' && env.CLOUDFLARE_API_TOKEN !== '') {
    return env.CLOUDFLARE_API_TOKEN;
  }
  const configHome = env?.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== ''
    ? env.XDG_CONFIG_HOME
    : join(home, '.config');
  const candidates = [
    join(configHome, 'wrangler', 'config', 'default.toml'),
    join(home, '.wrangler', 'config', 'default.toml'),
  ];
  for (const path of candidates) {
    try {
      const text = await readFile(path, 'utf8');
      const match = /oauth_token\s*=\s*"([^"]+)"/u.exec(text);
      if (match?.[1]) return match[1];
    } catch {
      // Missing or unreadable wrangler config: try the next source.
    }
  }
  return null;
}

export async function writeKeysFile(path, { accountId, accessKeyId, secretAccessKey }, { force = false } = {}) {
  if (typeof accountId !== 'string' || !/^[0-9a-f]{32}$/iu.test(accountId)) {
    throw new Error('accountId must be a 32-character hex account id');
  }
  for (const [name, value, maximum] of [
    ['accessKeyId', accessKeyId, 128],
    ['secretAccessKey', secretAccessKey, 256],
  ]) {
    if (
      typeof value !== 'string'
      || value.length < 1
      || value.length > maximum
      || /[\u0000-\u0020\u007f]/u.test(value)
    ) throw new Error(`S3 keys file ${name} is invalid`);
  }
  const output = resolve(path);
  const content = `${JSON.stringify({ accountId, accessKeyId, secretAccessKey }, null, 2)}\n`;
  await writeFile(output, content, {
    encoding: 'utf8',
    flag: force ? 'w' : 'wx',
    mode: 0o600,
  });
  await chmod(output, 0o600);
  return output;
}
