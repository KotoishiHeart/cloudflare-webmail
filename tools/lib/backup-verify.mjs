import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createObjectProgress } from './backup-files.mjs';
import {
  extractD1ObjectKeys,
  validateBackupManifest,
  validateObjectDescriptor,
  verifyDescriptor,
} from './backup-format.mjs';

// Verifies a backup directory: the manifest, the D1 export, and every
// stored object (re-read and re-hashed). The optional log receives
// progress lines on stderr; without it verification is silent.
export async function verifyBackup(backupInput, log = () => {}) {
  const backup = resolve(backupInput);
  const manifest = JSON.parse(await readFile(join(backup, 'manifest.json'), 'utf8'));
  validateBackupManifest(manifest);
  const d1Content = (await verifyDescriptor(backup, manifest.d1)).toString('utf8');
  const d1ObjectKeys = extractD1ObjectKeys(d1Content);
  const seen = new Set();
  for (const object of manifest.objects) {
    validateObjectDescriptor(object);
    if (seen.has(object.key)) throw new Error(`duplicate backup object key: ${object.key}`);
    seen.add(object.key);
    if (!d1ObjectKeys.has(object.key)) {
      throw new Error(`D1 export does not reference object: ${object.key}`);
    }
  }
  await verifyObjects(backup, manifest.objects, log);
  if (manifest.counts.objects !== manifest.objects.length) {
    throw new Error('backup object count does not match manifest');
  }
  return manifest;
}

async function verifyObjects(backup, objects, log) {
  const concurrency = 32;
  const progress = createObjectProgress(log, objects.length, 'Verifying backup objects');
  for (let offset = 0; offset < objects.length; offset += concurrency) {
    await Promise.all(
      objects.slice(offset, offset + concurrency)
        .map((object) => verifyDescriptor(backup, object)),
    );
    progress.tick(Math.min(offset + concurrency, objects.length));
  }
  progress.finish(objects.length);
}
