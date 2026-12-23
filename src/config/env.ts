import { z } from 'zod';
import { loadEnvFiles } from './load-env.js';

loadEnvFiles();

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

const csv = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(0).max(65535).default(5050), // 0 = random free port (tests)
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),

  // Frontend origin(s). CLIENT_URL is the canonical app URL used in email links.
  CLIENT_URL: z.url(),
  CORS_ORIGINS: csv.optional(),

  // Database
  DATABASE_URL: z.url(),
  DB_SCHEMA: z
    .string()
    .regex(/^[a-z_][a-z0-9_]*$/, 'DB_SCHEMA must be a simple lowercase identifier')
    .default('public'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  // PEM CA certificate of a managed Postgres (e.g. Aiven). Literal "\n" sequences are accepted for one-line env values.
  DB_SSL_CA: z.string().optional(),

  // Redis (optional – enables a shared rate-limit store; readiness checks it when set)
  REDIS_URL: z.url().optional(),

  // Auth secrets
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL: z.string().regex(/^\d+[smhd]$/, 'JWT_ACCESS_TTL must look like 15m, 1h, 900s').default('15m'),
  JWT_ISSUER: z.string().default('smartdesk-ai'),
  JWT_AUDIENCE: z.string().default('smartdesk-ai-web'),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  TOKEN_HASH_SECRET: z.string().min(32, 'TOKEN_HASH_SECRET must be at least 32 characters'),
  DATA_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'DATA_ENCRYPTION_KEY must be 64 hex chars (32 bytes)'),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(240).default(30),
  EMAIL_VERIFICATION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  INVITATION_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),

  // Tickets & attachments
  STORAGE_DIR: z.string().optional(),
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().min(1024).max(50 * 1024 * 1024).default(10 * 1024 * 1024),
  ATTACHMENT_MAX_FILES: z.coerce.number().int().min(1).max(10).default(5),
  TICKET_REOPEN_WINDOW_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  TICKET_MAX_REOPENS: z.coerce.number().int().min(0).max(20).default(3),
  TICKET_AUTO_CLOSE_DAYS: z.coerce.number().int().min(1).max(90).default(7),

  // Cookies
  COOKIE_SAMESITE: z.enum(['strict', 'lax', 'none']).default('strict'),
  COOKIE_SECURE: bool.optional(),

  // Mail (SMTP_HOST missing => emails are logged instead of sent, except in production)
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_MAIL: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_FROM: z.string().optional(),

  // Rate limiting
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(20),

  // AI providers (used from Phase 5 on; validated now so misconfig fails fast)
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().optional(),
  EMBEDDING_MODEL: z.string().optional(),
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).default(20000),
  AI_USER_REQUESTS_PER_10_MIN: z.coerce.number().int().min(1).default(20),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  AI_CHAT_MAX_TOKENS: z.coerce.number().int().min(128).max(8192).default(1200),
  /** Hard per-organization daily token budget across chat + embeddings (cost control). */
  AI_ORG_DAILY_TOKEN_LIMIT: z.coerce.number().int().min(1000).default(1_000_000),
  KB_MAX_FILE_BYTES: z.coerce.number().int().min(1024).default(20 * 1024 * 1024),
  KB_CHUNK_SIZE: z.coerce.number().int().min(200).max(8000).default(1200),
  KB_CHUNK_OVERLAP: z.coerce.number().int().min(0).max(2000).default(200),
  KB_MAX_CHUNKS_PER_DOCUMENT: z.coerce.number().int().min(1).default(800),
  KB_INDEX_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  RAG_TOP_K: z.coerce.number().int().min(1).max(20).default(5),
  /** Minimum cosine similarity (0..1) for a chunk to count as relevant. */
  RAG_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.55),
});

export type Env = z.infer<typeof envSchema>;

function parseEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    // Only variable names and reasons are printed – never values.
    const issues = result.error.issues
      .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    console.error(`Invalid environment configuration:\n${issues}`);
    process.exit(1);
  }
  const env = result.data;
  if (env.NODE_ENV === 'production') {
    const missing: string[] = [];
    // Gmail accounts default to smtp.gmail.com (see config.mail.host), so SMTP_HOST is optional for them.
    if (!env.SMTP_HOST && !env.SMTP_MAIL?.toLowerCase().endsWith('@gmail.com')) missing.push('SMTP_HOST');
    if (!env.SMTP_MAIL) missing.push('SMTP_MAIL');
    if (!env.SMTP_PASSWORD) missing.push('SMTP_PASSWORD');
    if (env.COOKIE_SECURE === false) missing.push('COOKIE_SECURE must not be false');
    if (missing.length) {
      console.error(`Production configuration incomplete: ${missing.join(', ')}`);
      process.exit(1);
    }
  }
  return env;
}

export const env = Object.freeze(parseEnv());
