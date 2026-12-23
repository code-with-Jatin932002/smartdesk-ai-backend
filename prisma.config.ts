import { defineConfig } from 'prisma/config';
import { loadEnvFiles, buildDatabaseUrl } from './src/config/load-env.js';

loadEnvFiles();
const databaseUrl = buildDatabaseUrl();

// DB_SCHEMA lets the test suite run in an isolated Postgres schema of the same database
// (e.g. smartdesk_test) without ever touching the development tables in "public".
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  ...(databaseUrl ? { datasource: { url: databaseUrl } } : {}),
});
