import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { pgConnectionConfig } from './db-connection.js';
import { env } from './env.js';
import { config } from './index.js';
import { logger } from './logger.js';

const adapter = new PrismaPg(
  { ...pgConnectionConfig(env.DATABASE_URL, env.DB_SSL_CA), max: config.db.poolMax },
  config.db.schema === 'public' ? undefined : { schema: config.db.schema },
);

export const prisma = new PrismaClient({
  adapter,
  log: [
    { emit: 'event', level: 'warn' },
    { emit: 'event', level: 'error' },
  ],
});

prisma.$on('warn', (e) => logger.warn({ prisma: e.message }, 'prisma warning'));
prisma.$on('error', (e) => logger.error({ prisma: e.message }, 'prisma error'));

export type DbClient = typeof prisma;
