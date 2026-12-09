import { access, rename, unlink, writeFile } from 'node:fs/promises';

// Progress logging seam: the CLI runner logs to stderr so stdout stays a
// clean JSON summary; runners without a log function stay silent.
export function backupLog(runner) {
  return typeof runner?.log === 'function' ? (message) => runner.log(message) : () => {};
}

// Progress reporter for long per-object loops. Logs every `every` items
// plus a final line with elapsed seconds, so a 250k-object backup shows
// life on stderr without spamming and stdout stays a clean JSON summary.
export function createObjectProgress(log, total, label, every = 10000) {
  const startedAt = Date.now();
  let logged = 0;
  const elapsed = () => ((Date.now() - startedAt) / 1000).toFixed(1);
  return {
    tick(done) {
      if (done - logged >= every || done === total) {
        log(`${label}: ${done} / ${total} (${elapsed()}s)\n`);
        logged = done;
      }
    },
    finish(done) {
      if (done !== logged && done > 0) {
        log(`${label}: ${done} / ${total} (${elapsed()}s)\n`);
        logged = done;
      }
    },
  };
}

export async function writeJsonAtomic(path, value) {
  const temporary = `${path}.partial`;
  await removePartial(temporary);
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  await rename(temporary, path);
}

export async function removePartial(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}
