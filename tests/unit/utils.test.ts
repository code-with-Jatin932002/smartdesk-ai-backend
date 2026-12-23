import { describe, expect, it } from 'vitest';
import { and, buildDateRangeFilter, buildOrderBy, buildSearchFilter, sortQuerySchema } from '../../src/utils/filtering.js';
import { buildPaginationMeta, paginationQuerySchema, toPrismaPagination } from '../../src/utils/pagination.js';
import { decrypt, encrypt, generateToken, hashToken } from '../../src/utils/crypto.js';
import { durationToSeconds } from '../../src/utils/duration.js';
import { slugify } from '../../src/utils/slug.js';

describe('pagination', () => {
  it('parses and clamps query values', () => {
    expect(paginationQuerySchema.parse({})).toEqual({ page: 1, limit: 20 });
    expect(paginationQuerySchema.parse({ page: '3', limit: '50' })).toEqual({ page: 3, limit: 50 });
    expect(paginationQuerySchema.safeParse({ limit: '1000' }).success).toBe(false);
    expect(paginationQuerySchema.safeParse({ page: '0' }).success).toBe(false);
  });

  it('computes skip/take and meta', () => {
    expect(toPrismaPagination({ page: 3, limit: 10 })).toEqual({ skip: 20, take: 10 });
    expect(buildPaginationMeta(45, { page: 2, limit: 20 })).toEqual({
      page: 2, limit: 20, total: 45, totalPages: 3, hasNextPage: true, hasPrevPage: true,
    });
    expect(buildPaginationMeta(0, { page: 1, limit: 20 }).totalPages).toBe(1);
  });
});

describe('filtering', () => {
  it('builds nested orderBy and search filters', () => {
    expect(buildOrderBy('user.email', 'asc')).toEqual({ user: { email: 'asc' } });
    expect(buildSearchFilter('ann', ['name', 'user.email'])).toEqual({
      OR: [{ name: { contains: 'ann', mode: 'insensitive' } }, { user: { email: { contains: 'ann', mode: 'insensitive' } } }],
    });
    expect(buildSearchFilter(undefined, ['name'])).toBeUndefined();
  });

  it('only allows whitelisted sort fields', () => {
    const schema = sortQuerySchema(['createdAt', 'name'] as const, 'createdAt');
    expect(schema.parse({})).toEqual({ sortBy: 'createdAt', sortOrder: 'desc' });
    expect(schema.safeParse({ sortBy: 'passwordHash' }).success).toBe(false);
  });

  it('combines filters and date ranges', () => {
    const from = new Date('2026-01-01');
    expect(buildDateRangeFilter(from)).toEqual({ gte: from });
    expect(buildDateRangeFilter()).toBeUndefined();
    expect(and({ a: 1 }, undefined, {})).toEqual({ a: 1 });
    expect(and({ a: 1 }, { b: 2 })).toEqual({ AND: [{ a: 1 }, { b: 2 }] });
  });
});

describe('crypto', () => {
  it('hashes tokens deterministically without exposing them', () => {
    const t = generateToken();
    expect(hashToken(t)).toBe(hashToken(t));
    expect(hashToken(t)).toHaveLength(64);
    expect(hashToken(t)).not.toContain(t);
  });

  it('round-trips AES-GCM and detects tampering', () => {
    const enc = encrypt('secret value');
    expect(enc).not.toContain('secret');
    expect(decrypt(enc)).toBe('secret value');
    const [iv, tag, data] = enc.split('.');
    const tampered = [iv, tag, data!.slice(0, -2) + (data!.endsWith('A') ? 'BB' : 'AA')].join('.');
    expect(() => decrypt(tampered)).toThrow();
  });
});

describe('misc', () => {
  it('parses durations and slugs', () => {
    expect(durationToSeconds('15m')).toBe(900);
    expect(durationToSeconds('2h')).toBe(7200);
    expect(() => durationToSeconds('15 minutes')).toThrow();
    expect(slugify('  Acme IT — Support Ünit!! ')).toBe('acme-it-support-unit');
  });
});

describe('pgConnectionConfig (managed Postgres SSL)', () => {
  it('leaves local URLs without sslmode untouched', async () => {
    const { pgConnectionConfig } = await import('../../src/config/db-connection.js');
    expect(pgConnectionConfig('postgresql://u:p@localhost:5433/db')).toEqual({ connectionString: 'postgresql://u:p@localhost:5433/db' });
  });
  it('moves sslmode=require out of the URL and verifies with a CA when provided', async () => {
    const { pgConnectionConfig } = await import('../../src/config/db-connection.js');
    const noCa = pgConnectionConfig('postgres://u:p@h.aivencloud.com:12345/defaultdb?sslmode=require');
    expect(noCa.connectionString).toBe('postgres://u:p@h.aivencloud.com:12345/defaultdb');
    expect(noCa.ssl).toEqual({ rejectUnauthorized: false });
    const withCa = pgConnectionConfig('postgres://u:p@h:1/db?sslmode=require', '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----');
    expect(withCa.ssl).toEqual({ ca: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----', rejectUnauthorized: true });
  });
});
