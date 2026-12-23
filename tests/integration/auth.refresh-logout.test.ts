import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { V1, api, bearer, login, refreshCookieFrom, registerAccount } from '../helpers/api.js';

const refresh = (cookie?: string) => {
  const req = api().post(`${V1}/auth/refresh`);
  return cookie ? req.set('Cookie', cookie) : req;
};

describe('refresh token rotation', () => {
  it('issues a new access token and rotates the refresh cookie', async () => {
    const acc = await registerAccount();
    const res = await refresh(acc.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toEqual(expect.any(String));
    const next = refreshCookieFrom(res);
    expect(next).toBeDefined();
    expect(next).not.toBe(acc.cookie);

    const me = await api().get(`${V1}/users/me`).set(bearer(res.body.data.accessToken));
    expect(me.status).toBe(200);

    // and the rotated token keeps working
    expect((await refresh(next)).status).toBe(200);
  });

  it('detects reuse of a rotated token and revokes the whole session', async () => {
    const acc = await registerAccount();
    const first = await refresh(acc.cookie);
    const rotated = refreshCookieFrom(first)!;

    const replay = await refresh(acc.cookie); // attacker replays the old token
    expect(replay.status).toBe(401);

    // legitimate holder's newer token is now dead too (family revoked)
    expect((await refresh(rotated)).status).toBe(401);
    // and so is the access token bound to that session
    expect((await api().get(`${V1}/users/me`).set(bearer(first.body.data.accessToken))).status).toBe(401);

    const session = await prisma.session.findFirstOrThrow({ where: { userId: acc.userId } });
    expect(session.revokedReason).toBe('refresh_token_reuse');
  });

  it('rejects missing, unknown and expired refresh tokens', async () => {
    const acc = await registerAccount();
    expect((await refresh()).status).toBe(401);
    expect((await refresh('sd_rt=' + 'x'.repeat(64))).status).toBe(401);

    await prisma.refreshToken.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await refresh(acc.cookie)).status).toBe(401);
  });

  it('rejects refresh from an untrusted Origin (CSRF)', async () => {
    const acc = await registerAccount();
    const res = await refresh(acc.cookie).set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
  });
});

describe('logout', () => {
  it('revokes the session: refresh and access tokens stop working', async () => {
    const acc = await registerAccount();
    const res = await api().post(`${V1}/auth/logout`).set('Cookie', acc.cookie).set(bearer(acc.accessToken));
    expect(res.status).toBe(200);
    expect(res.headers['set-cookie']?.[0]).toMatch(/Expires=Thu, 01 Jan 1970/);

    expect((await refresh(acc.cookie)).status).toBe(401);
    expect((await api().get(`${V1}/users/me`).set(bearer(acc.accessToken))).status).toBe(401);
  });

  it('is idempotent without credentials', async () => {
    expect((await api().post(`${V1}/auth/logout`)).status).toBe(200);
  });

  it('logout-all revokes every session of the user', async () => {
    const acc = await registerAccount();
    const second = await login(acc.email);
    const res = await api().post(`${V1}/auth/logout-all`).set(bearer(acc.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data.revokedSessions).toBe(2);
    expect((await refresh(refreshCookieFrom(second))).status).toBe(401);
    expect((await api().get(`${V1}/users/me`).set(bearer(second.body.data.accessToken))).status).toBe(401);
  });
});

describe('session management', () => {
  it('lists own sessions and revokes another device', async () => {
    const acc = await registerAccount();
    const other = await login(acc.email);

    const list = await api().get(`${V1}/auth/sessions`).set(bearer(acc.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    const otherSession = list.body.data.find((s: { current: boolean }) => !s.current);

    const del = await api().delete(`${V1}/auth/sessions/${otherSession.id}`).set(bearer(acc.accessToken));
    expect(del.status).toBe(200);
    expect((await api().get(`${V1}/users/me`).set(bearer(other.body.data.accessToken))).status).toBe(401);
    expect((await api().get(`${V1}/users/me`).set(bearer(acc.accessToken))).status).toBe(200);
  });

  it("cannot revoke another user's session (404, not 403)", async () => {
    const alice = await registerAccount();
    const bob = await registerAccount();
    const bobSession = await prisma.session.findFirstOrThrow({ where: { userId: bob.userId } });
    const res = await api().delete(`${V1}/auth/sessions/${bobSession.id}`).set(bearer(alice.accessToken));
    expect(res.status).toBe(404);
    expect((await api().get(`${V1}/users/me`).set(bearer(bob.accessToken))).status).toBe(200);
  });
});
