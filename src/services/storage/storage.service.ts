import crypto from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../../config/index.js';

/**
 * Private file storage. Files are written under random keys (never user-supplied names),
 * outside any static/public directory, and are only ever served through authorised
 * endpoints. Swap this implementation for S3/GCS without touching callers.
 */
export interface FileStorage {
  put(organizationId: string, data: Buffer): Promise<string>;
  read(key: string): ReadStream;
  remove(key: string): Promise<void>;
}

const KEY_RE = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/;

function resolveKey(key: string): string {
  if (!KEY_RE.test(key)) throw new Error('Invalid storage key');
  const root = config.storage.root;
  const full = path.resolve(root, key);
  if (!full.startsWith(root + path.sep)) throw new Error('Storage key escapes storage root');
  return full;
}

export const localStorage: FileStorage = {
  async put(organizationId, data) {
    const key = `${organizationId}/${crypto.randomUUID()}`;
    const full = resolveKey(key);
    await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
    await fs.writeFile(full, data, { mode: 0o600, flag: 'wx' });
    return key;
  },
  read(key) {
    return createReadStream(resolveKey(key));
  },
  async remove(key) {
    await fs.rm(resolveKey(key), { force: true });
  },
};

export const storage: FileStorage = localStorage;
