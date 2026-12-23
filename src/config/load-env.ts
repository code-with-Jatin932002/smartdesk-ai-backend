import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

let loaded = false;

/**
 * Loads `.env.<NODE_ENV>` (non-secret overrides, e.g. .env.test) and then `.env` (secrets).
 * Values already in process.env always win; the first file that defines a key wins after that.
 */
export function loadEnvFiles(): void {
  if (loaded) return;
  loaded = true;
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  dotenv.config({
    path: [path.join(backendRoot, `.env.${nodeEnv}`), path.join(backendRoot, '.env')],
    quiet: true,
  });
}

/** DATABASE_URL with the optional DB_SCHEMA applied as the `schema` query param (undefined if unset). */
export function buildDatabaseUrl(): string | undefined {
  const raw = process.env.DATABASE_URL;
  if (!raw) return undefined;
  const schema = process.env.DB_SCHEMA;
  if (!schema || schema === 'public') return raw;
  const url = new URL(raw);
  url.searchParams.set('schema', schema);
  return url.toString();
}
