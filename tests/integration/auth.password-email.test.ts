import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import { testOutbox } from '../../src/services/mail/mail.service.js';
import { PASSWORD, V1, api, bearer, lastMailTokenFor, login, registerAccount, uniqueEmail } from '../helpers/api.js';

const NEW_PASSWORD = 'An0therStrongOne!';

describe('forgot / reset password', () => {
  it('responds identically for known and unknown emails (no enumeration)', async () => {
    const acc = await registerAccount();
    const known = await api().post(`${V1}/auth/forgot-password`).send({ email: acc.email });
    const unknown = await api().post(`${V1}/auth/forgot-password`).send({ email: uniqueEmail('ghost') });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
    expect(testOutbox.filter((m) => m.subject.includes('Reset'))).toHaveLength(1);
  });

  it('resets the password with a valid token and revokes all sessions', async () => {
    const acc = await registerAccount();
    await api().post(`${V1}/auth/forgot-password`).send({ email: acc.email });
    const token = lastMailTokenFor(acc.email, 'reset-password');

    const res = await api().post(`${V1}/auth/reset-password`).send({ token, password: NEW_PASSWORD });
    expect(res.status).toBe(200);

    expect((await login(acc.email, PASSWORD)).status).toBe(401);
    expect((await login(acc.email, NEW_PASSWORD)).status).toBe(200);
    expect((await api().get(`${V1}/users/me`).set(bearer(acc.accessToken))).status).toBe(401);
    expect((await api().post(`${V1}/auth/refresh`).set('Cookie', acc.cookie)).status).toBe(401);
  });

  it('reset tokens are single-use', async () => {
    const acc = await registerAccount();
    await api().post(`${V1}/auth/forgot-password`).send({ email: acc.email });
    const token = lastMailTokenFor(acc.email, 'reset-password');
    expect((await api().post(`${V1}/auth/reset-password`).send({ token, password: NEW_PASSWORD })).status).toBe(200);
    expect((await api().post(`${V1}/auth/reset-password`).send({ token, password: 'Yet4notherOne' })).status).toBe(400);
  });

  it('rejects expired tokens', async () => {
    const acc = await registerAccount();
    await api().post(`${V1}/auth/forgot-password`).send({ email: acc.email });
    const token = lastMailTokenFor(acc.email, 'reset-password');
    await prisma.userToken.updateMany({ where: { type: 'PASSWORD_RESET' }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await api().post(`${V1}/auth/reset-password`).send({ token, password: NEW_PASSWORD });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('This link is invalid or has expired');
  });

  it('a newer reset request invalidates the older link', async () => {
    const acc = await registerAccount();
    await api().post(`${V1}/auth/forgot-password`).send({ email: acc.email });
    const first = lastMailTokenFor(acc.email, 'reset-password');
    await api().post(`${V1}/auth/forgot-password`).send({ email: acc.email });
    expect((await api().post(`${V1}/auth/reset-password`).send({ token: first, password: NEW_PASSWORD })).status).toBe(400);
  });

  it('verification tokens cannot be used as reset tokens', async () => {
    const acc = await registerAccount();
    const verifyToken = lastMailTokenFor(acc.email, 'verify-email');
    expect((await api().post(`${V1}/auth/reset-password`).send({ token: verifyToken, password: NEW_PASSWORD })).status).toBe(400);
  });
});

describe('email verification', () => {
  it('verifies the email with the token from the registration email', async () => {
    const acc = await registerAccount();
    const token = lastMailTokenFor(acc.email, 'verify-email');
    expect((await api().post(`${V1}/auth/verify-email`).send({ token })).status).toBe(200);
    const me = await api().get(`${V1}/users/me`).set(bearer(acc.accessToken));
    expect(me.body.data.user.emailVerified).toBe(true);
    expect((await api().post(`${V1}/auth/verify-email`).send({ token })).status).toBe(400); // single use
  });

  it('resend invalidates the previous link', async () => {
    const acc = await registerAccount();
    const first = lastMailTokenFor(acc.email, 'verify-email');
    const res = await api().post(`${V1}/auth/resend-verification`).set(bearer(acc.accessToken));
    expect(res.status).toBe(200);
    expect((await api().post(`${V1}/auth/verify-email`).send({ token: first })).status).toBe(400);
    const second = lastMailTokenFor(acc.email, 'verify-email');
    expect((await api().post(`${V1}/auth/verify-email`).send({ token: second })).status).toBe(200);
  });
});

describe('profile & change password', () => {
  it('updates own profile only with allowed fields', async () => {
    const acc = await registerAccount();
    const ok = await api().patch(`${V1}/users/me`).set(bearer(acc.accessToken)).send({ firstName: 'Grace' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.firstName).toBe('Grace');
    const bad = await api().patch(`${V1}/users/me`).set(bearer(acc.accessToken)).send({ email: 'x@y.com' });
    expect(bad.status).toBe(400);
  });

  it('changes password and signs out other sessions but keeps the current one', async () => {
    const acc = await registerAccount();
    const other = await login(acc.email);
    const res = await api()
      .post(`${V1}/users/me/change-password`)
      .set(bearer(acc.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.status).toBe(200);
    expect((await api().get(`${V1}/users/me`).set(bearer(acc.accessToken))).status).toBe(200);
    expect((await api().get(`${V1}/users/me`).set(bearer(other.body.data.accessToken))).status).toBe(401);
    expect((await login(acc.email, NEW_PASSWORD)).status).toBe(200);
  });

  it('rejects a wrong current password', async () => {
    const acc = await registerAccount();
    const res = await api()
      .post(`${V1}/users/me/change-password`)
      .set(bearer(acc.accessToken))
      .send({ currentPassword: 'Wr0ngPassword', newPassword: NEW_PASSWORD });
    expect(res.status).toBe(400);
  });
});
