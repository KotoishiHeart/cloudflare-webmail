import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Local credential handling for the R2 backup token: where the
// Cloudflare auth token comes from, and how the derived S3 keys file
// is written. The token value itself is never printed or stored
// anywhere except the keys file (mode 600).
//
// Wrangler keeps its login under the global config directory, which
// is ~/.config/.wrangler (XDG) or the legacy ~/.wrangler, with the
// auth file at config/default.toml. Wrangler 4 stores the login
// encrypted in config/default.enc when the OS keyring is in use, and
// a script cannot read that; in that case the user must set
// CLOUDFLARE_API_TOKEN (a parent token with Account API Tokens Write)
// or log in with the keyring disabled so the token is plaintext.
export function wranglerConfigDirs({ env = process.env, home = homedir() } = {}) {
  const configHome = env?.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== ''
    ? env.XDG_CONFIG_HOME
    : join(home, '.config');
  return [join(configHome, '.wrangler'), join(home, '.wrangler')];
}

export async function readAuthToken({ env = process.env, home = homedir() } = {}) {
  if (typeof env?.CLOUDFLARE_API_TOKEN === 'string' && env.CLOUDFLARE_API_TOKEN !== '') {
    return env.CLOUDFLARE_API_TOKEN;
  }
  for (const dir of wranglerConfigDirs({ env, home })) {
    try {
      const text = await readFile(join(dir, 'config', 'default.toml'), 'utf8');
      const match = /oauth_token\s*=\s*"([^"]+)"/u.exec(text);
      if (match?.[1]) return match[1];
    } catch {
      // Missing or unreadable wrangler config: try the next source.
    }
  }
  return null;
}

export async function hasEncryptedWranglerAuth({ env = process.env, home = homedir() } = {}) {
  for (const dir of wranglerConfigDirs({ env, home })) {
    try {
      await stat(join(dir, 'config', 'default.enc'));
      return true;
    } catch {
      // No encrypted auth file here.
    }
  }
  return false;
}

export async function requireAuthToken({ env = process.env, home = homedir() } = {}) {
  const token = await readAuthToken({ env, home });
  if (token !== null) return token;
  if (await hasEncryptedWranglerAuth({ env, home })) {
    throw new Error(
      'the wrangler login is stored encrypted (config/default.enc) and cannot be read by this tool: '
      + 'set CLOUDFLARE_API_TOKEN to a parent token with Account API Tokens Write, '
      + 'or log in with CLOUDFLARE_AUTH_USE_KEYRING=false npx wrangler login so the token is stored in plaintext',
    );
  }
  throw new Error('no Cloudflare auth token found: set CLOUDFLARE_API_TOKEN or run npx wrangler login');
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
