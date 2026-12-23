import { config } from '../../src/config/index.js';
import { prisma } from '../../src/config/prisma.js';

const TABLES = [
  'notifications',
  'sla_events',
  'ticket_ai_insights',
  'ticket_embeddings',
  'ai_usage',
  'conversation_messages',
  'conversations',
  'kb_chunks',
  'kb_articles',
  'kb_categories',
  'ticket_activities',
  'ticket_attachments',
  'ticket_comments',
  'tickets',
  'audit_logs',
  'team_members',
  'teams',
  'invitations',
  'platform_settings',
  'refresh_tokens',
  'sessions',
  'user_tokens',
  'memberships',
  'users',
  'organizations',
];

/** Empties the TEST schema. Refuses to run anywhere else. */
export async function resetDb(): Promise<void> {
  const schema = config.db.schema;
  if (!config.isTest || schema === 'public' || !/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`Refusing to reset database: env=${config.env}, schema=${schema}`);
  }
  const list = TABLES.map((t) => `"${schema}"."${t}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
