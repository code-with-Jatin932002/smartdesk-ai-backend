import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { testOutbox } from '../../src/services/mail/mail.service.js';
import { PASSWORD, V1, api, bearer, login, rawSetCookie, registerAccount, uniqueEmail } from '../helpers/api.js';

describe('registration', () => {
  it('creates organization, owner membership and session; returns tokens', async () => {
    const email = uniqueEmail();
    const res = await api()
      .post(`${V1}/auth/register`)
      .send({ organizationName: 'Globex Corp', firstName: 'Ada', lastName: 'Lovelace', email: email.toUpperCase(), password: PASSWORD });

    expect(res.status).toBe(201);
    const { data } = res.body;
    expect(data.user).toMatchObject({ email, firstName: 'Ada', emailVerified: false });
    expect(data.user.passwordHash).toBeUndefined();
    expect(data.organization).toMatchObject({ name: 'Globex Corp' });
    expect(data.organization.slug).toMatch(/^globex-corp-[a-f0-9]{6}$/);
    expect(data.membership).toMatchObject({ role: 'IT_ADMIN', isOwner: true });
    expect(data.permissions).toEqual(expect.arrayContaining(['members:invite', 'tickets:read:all']));
    expect(data.permissions).not.toContain('platform:stats:read');
    expect(data.tokenType).toBe('Bearer');
    expect(typeof data.accessToken).toBe('string');
    expect(data.refreshToken).toBeUndefined(); // refresh token only travels in the cookie

    const cookie = rawSetCookie(res)!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(cookie).toMatch(/Path=\/api\/v1\/auth/);

    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(testOutbox.some((m) => m.to === email && m.subject.includes('Verify'))).toBe(true);
  });

  it('stores only hashes of refresh and verification tokens', async () => {
    const acc = await registerAccount();
    const rawRefresh = acc.cookie.split('=')[1]!;
    const tokens = await prisma.refreshToken.findMany();
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.tokenHash).not.toBe(rawRefresh);
    expect(tokens[0]!.tokenHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects duplicate emails (case-insensitive)', async () => {
    const acc = await registerAccount();
    const res = await api()
      .post(`${V1}/auth/register`)
      .send({ organizationName: 'Other', firstName: 'A', lastName: 'B', email: acc.email.toUpperCase(), password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('ignores/rejects client-supplied organizationId and role', async () => {
    const res = await api()
      .post(`${V1}/auth/register`)
      .send({
        organizationName: 'Sneaky', firstName: 'A', lastName: 'B', email: uniqueEmail(), password: PASSWORD,
        organizationId: '11111111-1111-1111-1111-111111111111', role: 'OWNER',
      });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('enforces the password policy', async () => {
    const res = await api()
      .post(`${V1}/auth/register`)
      .send({ organizationName: 'Org', firstName: 'A', lastName: 'B', email: uniqueEmail(), password: 'allletters' });
    expect(res.status).toBe(400);
  });
});

describe('login', () => {
  it('logs in with valid credentials and the access token works', async () => {
    const acc = await registerAccount();
    const res = await login(acc.email);
    expect(res.status).toBe(200);
    expect(res.body.data.organization.id).toBe(acc.organizationId);
    expect(rawSetCookie(res)).toMatch(/HttpOnly/i);

    const me = await api().get(`${V1}/users/me`).set(bearer(res.body.data.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.data.user.email).toBe(acc.email);
  });

  it('gives the same generic error for wrong password and unknown email', async () => {
    const acc = await registerAccount();
    const wrong = await login(acc.email, 'Wr0ngPassword!');
    const unknown = await login(uniqueEmail('ghost'));
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });

  it('rejects missing, malformed and forged access tokens', async () => {
    const acc = await registerAccount();
    expect((await api().get(`${V1}/users/me`)).status).toBe(401);
    expect((await api().get(`${V1}/users/me`).set('Authorization', 'Bearer nope')).status).toBe(401);

    const [h, p] = acc.accessToken.split('.');
    const forged = `${h}.${p}.${'A'.repeat(43)}`;
    expect((await api().get(`${V1}/users/me`).set(bearer(forged))).status).toBe(401);

    const noneAlg = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${p}.`;
    expect((await api().get(`${V1}/users/me`).set('Authorization', `Bearer ${noneAlg}`)).status).toBe(401);
  });
});
