import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { V1, api } from '../helpers/api.js';

describe('platform: health, errors, security headers', () => {
  it('GET /api/health is a liveness probe', async () => {
    const res = await api().get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: { status: 'ok' } });
  });

  it('GET /api/health/ready checks the database', async () => {
    const res = await api().get('/api/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ status: 'ready', checks: { database: 'up', redis: 'disabled' } });
  });

  it('returns the standard error body for unknown routes, with a request id', async () => {
    const res = await api().get(`${V1}/does-not-exist`);
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  });

  it('rejects malformed JSON without leaking parser internals', async () => {
    const res = await api().post(`${V1}/auth/login`).set('Content-Type', 'application/json').send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'BAD_REQUEST', message: 'Malformed request body' });
    expect(JSON.stringify(res.body)).not.toMatch(/stack|SyntaxError/);
  });

  it('returns field-level validation errors', async () => {
    const res = await api().post(`${V1}/auth/register`).send({ email: 'not-an-email', password: 'short' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const paths = res.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(['body.email', 'body.password', 'body.organizationName']));
  });

  it('sets security headers and hides the framework', async () => {
    const res = await api().get('/api/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('allows CORS only for the configured client origin', async () => {
    const ok = await api().get('/api/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const bad = await api().get('/api/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });
});
