import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from './env.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const isProd = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';
const isDev = env.NODE_ENV === 'development';

/**
 * Per-environment configuration. Everything the app reads goes through here,
 * never through process.env directly.
 */
export const config = Object.freeze({
  env: env.NODE_ENV,
  isProd,
  isTest,
  isDev,
  port: env.PORT,
  trustProxy: env.TRUST_PROXY,
  apiPrefix: '/api/v1',

  log: {
    level: env.LOG_LEVEL ?? (isTest ? 'silent' : isProd ? 'info' : 'debug'),
    pretty: isDev,
  },

  clientUrl: env.CLIENT_URL.replace(/\/$/, ''),
  corsOrigins: env.CORS_ORIGINS ?? [env.CLIENT_URL.replace(/\/$/, '')],

  db: {
    schema: env.DB_SCHEMA,
    poolMax: env.DB_POOL_MAX,
  },

  redisUrl: env.REDIS_URL,

  auth: {
    jwtSecret: env.JWT_SECRET,
    accessTtl: env.JWT_ACCESS_TTL,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS,
    tokenHashSecret: env.TOKEN_HASH_SECRET,
    passwordResetTtlMinutes: env.PASSWORD_RESET_TTL_MINUTES,
    emailVerificationTtlHours: env.EMAIL_VERIFICATION_TTL_HOURS,
    invitationTtlDays: env.INVITATION_TTL_DAYS,
    refreshCookieName: isProd ? '__Secure-sd_rt' : 'sd_rt',
    refreshCookiePath: '/api/v1/auth',
    cookieSameSite: env.COOKIE_SAMESITE,
    cookieSecure: env.COOKIE_SECURE ?? isProd,
  },

  crypto: {
    dataEncryptionKey: env.DATA_ENCRYPTION_KEY,
  },

  mail: {
    // Gmail is the configured provider: default its SMTP host when only the account is set.
    host: env.SMTP_HOST ?? (env.SMTP_MAIL?.toLowerCase().endsWith('@gmail.com') ? 'smtp.gmail.com' : undefined),
    port: env.SMTP_PORT,
    user: env.SMTP_MAIL,
    password: env.SMTP_PASSWORD,
    from: env.MAIL_FROM ?? (env.SMTP_MAIL ? `SmartDesk AI <${env.SMTP_MAIL}>` : 'SmartDesk AI <no-reply@localhost>'),
  },

  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: isTest ? 10_000 : env.RATE_LIMIT_MAX,
    authMax: isTest ? 10_000 : env.AUTH_RATE_LIMIT_MAX,
  },

  ai: {
    // Tests never talk to real providers: keys are dropped and mocks are injected.
    groqApiKey: env.NODE_ENV === 'test' ? undefined : env.GROQ_API_KEY,
    groqModel: env.GROQ_MODEL ?? 'openai/gpt-oss-20b',
    geminiApiKey: env.NODE_ENV === 'test' ? undefined : env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL,
    embeddingModel: env.EMBEDDING_MODEL ?? 'gemini-embedding-001',
    /** Fixed by the kb_chunks.embedding column type (vector(768)). */
    embeddingDimensions: 768,
    requestTimeoutMs: env.AI_REQUEST_TIMEOUT_MS,
    maxRetries: env.AI_MAX_RETRIES,
    chatMaxTokens: env.AI_CHAT_MAX_TOKENS,
    orgDailyTokenLimit: env.AI_ORG_DAILY_TOKEN_LIMIT,
    userRequestsPer10Min: env.AI_USER_REQUESTS_PER_10_MIN,
  },

  kb: {
    maxFileBytes: env.KB_MAX_FILE_BYTES,
    chunkSize: env.KB_CHUNK_SIZE,
    chunkOverlap: Math.min(env.KB_CHUNK_OVERLAP, Math.floor(env.KB_CHUNK_SIZE / 2)),
    maxChunksPerDocument: env.KB_MAX_CHUNKS_PER_DOCUMENT,
    indexMaxAttempts: env.KB_INDEX_MAX_ATTEMPTS,
    topK: env.RAG_TOP_K,
    minScore: env.RAG_MIN_SCORE,
  },

  tickets: {
    reopenWindowDays: env.TICKET_REOPEN_WINDOW_DAYS,
    maxReopens: env.TICKET_MAX_REOPENS,
    autoCloseDays: env.TICKET_AUTO_CLOSE_DAYS,
  },

  storage: {
    /** Private directory, never served statically. Tests use a separate folder. */
    root: path.resolve(env.STORAGE_DIR ?? path.join(backendRoot, 'storage', isTest ? 'test-attachments' : 'attachments')),
    maxFileBytes: env.ATTACHMENT_MAX_BYTES,
    maxFiles: env.ATTACHMENT_MAX_FILES,
  },

  jobs: {
    enabled: !isTest,
  },
});

export type AppConfig = typeof config;
