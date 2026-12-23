import { execSync } from 'node:child_process';

/** Applies migrations to the isolated test schema once before the suite. */
export default function setup(): void {
  const env = { ...process.env, NODE_ENV: 'test', DB_SCHEMA: 'smartdesk_test' };
  execSync('npx prisma migrate deploy', { env, stdio: 'pipe' });
}
