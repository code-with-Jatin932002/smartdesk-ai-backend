import { describe, expect, it } from 'vitest';
import { scopeArgs } from '../../src/services/tenant-db.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

describe('tenant scoping (scopeArgs)', () => {
  it('adds organizationId to reads, updates and deletes', () => {
    for (const op of ['findFirst', 'findMany', 'findUnique', 'count', 'update', 'updateMany', 'delete', 'deleteMany']) {
      expect(scopeArgs(op, { where: { id: 'x' } }, ORG).where).toEqual({ id: 'x', organizationId: ORG });
    }
  });

  it('overrides an organizationId supplied by the caller', () => {
    expect(scopeArgs('findMany', { where: { organizationId: OTHER } }, ORG).where).toEqual({ organizationId: ORG });
    expect(scopeArgs('create', { data: { organizationId: OTHER, name: 'n' } }, ORG).data).toEqual({ organizationId: ORG, name: 'n' });
  });

  it('scopes queries without a where clause', () => {
    expect(scopeArgs('findMany', {}, ORG).where).toEqual({ organizationId: ORG });
    expect(scopeArgs('count', undefined, ORG).where).toEqual({ organizationId: ORG });
  });

  it('sets organizationId on createMany and upsert', () => {
    expect(scopeArgs('createMany', { data: [{ a: 1 }, { a: 2 }] }, ORG).data).toEqual([
      { a: 1, organizationId: ORG },
      { a: 2, organizationId: ORG },
    ]);
    const upsert = scopeArgs('upsert', { where: { id: 'x' }, create: { a: 1 }, update: {} }, ORG);
    expect(upsert.where).toEqual({ id: 'x', organizationId: ORG });
    expect(upsert.create).toEqual({ a: 1, organizationId: ORG });
  });

  it('rejects creates that try to connect an organization relation', () => {
    expect(() => scopeArgs('create', { data: { organization: { connect: { id: OTHER } } } }, ORG)).toThrow();
  });
});
