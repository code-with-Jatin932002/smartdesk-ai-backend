import '../helpers/setup-integration.js';
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/config/prisma.js';
import {
  PASSWORD,
  V1,
  addMember,
  api,
  bearer,
  lastInvitationToken,
  login,
  rawSetCookie,
  registerAccount,
  uniqueEmail,
} from '../helpers/api.js';

const invite = (token: string, body: Record<string, unknown>) =>
  api().post(`${V1}/organizations/current/invitations`).set(bearer(token)).send(body);
const accept = (body: Record<string, unknown>) => api().post(`${V1}/invitations/accept`).send(body);

describe('invitation workflow', () => {
  it('admin invites a new employee who accepts, gets an account and is logged in', async () => {
    const admin = await registerAccount({ organizationName: 'Initech' });
    const email = uniqueEmail('newhire');
    const created = await invite(admin.accessToken, { email, role: 'EMPLOYEE' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ email, role: 'EMPLOYEE', status: 'pending' });
    expect(JSON.stringify(created.body)).not.toMatch(/token/i);

    const token = lastInvitationToken(email);
    const preview = await api().post(`${V1}/invitations/preview`).send({ token });
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ email, role: 'EMPLOYEE', accountExists: false, organization: { name: 'Initech' } });

    const res = await accept({ token, password: PASSWORD, firstName: 'New', lastName: 'Hire' });
    expect(res.status).toBe(201);
    expect(res.body.data.membership.role).toBe('EMPLOYEE');
    expect(res.body.data.organization.id).toBe(admin.organizationId);
    expect(res.body.data.user.emailVerified).toBe(true);
    expect(rawSetCookie(res)).toMatch(/HttpOnly/i);

    expect((await login(email)).status).toBe(200);
    const list = await api().get(`${V1}/organizations/current/invitations?status=accepted`).set(bearer(admin.accessToken));
    expect(list.body.data).toHaveLength(1);
  });

  it('invitation tokens are single-use and stored only as hashes', async () => {
    const admin = await registerAccount();
    const email = uniqueEmail();
    await invite(admin.accessToken, { email, role: 'EMPLOYEE' });
    const token = lastInvitationToken(email);
    const row = await prisma.invitation.findFirstOrThrow({ where: { email } });
    expect(row.tokenHash).not.toBe(token);

    expect((await accept({ token, password: PASSWORD, firstName: 'A', lastName: 'B' })).status).toBe(201);
    expect((await accept({ token, password: PASSWORD, firstName: 'A', lastName: 'B' })).status).toBe(400);
  });

  it('revoked and expired invitations cannot be accepted', async () => {
    const admin = await registerAccount();
    const e1 = uniqueEmail();
    const inv = await invite(admin.accessToken, { email: e1, role: 'EMPLOYEE' });
    const t1 = lastInvitationToken(e1);
    expect((await api().delete(`${V1}/organizations/current/invitations/${inv.body.data.id}`).set(bearer(admin.accessToken))).status).toBe(200);
    expect((await accept({ token: t1, password: PASSWORD, firstName: 'A', lastName: 'B' })).status).toBe(400);

    const e2 = uniqueEmail();
    await invite(admin.accessToken, { email: e2, role: 'EMPLOYEE' });
    const t2 = lastInvitationToken(e2);
    await prisma.invitation.updateMany({ where: { email: e2 }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await accept({ token: t2, password: PASSWORD, firstName: 'A', lastName: 'B' })).status).toBe(400);
  });

  it('resend issues a new link and kills the old one; re-inviting replaces pending invitations', async () => {
    const admin = await registerAccount();
    const email = uniqueEmail();
    const inv = await invite(admin.accessToken, { email, role: 'EMPLOYEE' });
    const oldToken = lastInvitationToken(email);
    expect((await api().post(`${V1}/organizations/current/invitations/${inv.body.data.id}/resend`).set(bearer(admin.accessToken))).status).toBe(200);
    const newToken = lastInvitationToken(email);
    expect(newToken).not.toBe(oldToken);
    expect((await api().post(`${V1}/invitations/preview`).send({ token: oldToken })).status).toBe(400);

    await invite(admin.accessToken, { email, role: 'IT_SUPPORT_AGENT' });
    const pending = await api().get(`${V1}/organizations/current/invitations?status=pending`).set(bearer(admin.accessToken));
    expect(pending.body.data).toHaveLength(1);
    expect(pending.body.data[0].role).toBe('IT_SUPPORT_AGENT');
  });

  it('existing users must prove ownership with their password, then join a second organization', async () => {
    const orgA = await registerAccount({ organizationName: 'Org A' });
    const orgB = await registerAccount({ organizationName: 'Org B' });
    await invite(orgB.accessToken, { email: orgA.email, role: 'IT_SUPPORT_AGENT' });
    const token = lastInvitationToken(orgA.email);

    const preview = await api().post(`${V1}/invitations/preview`).send({ token });
    expect(preview.body.data.accountExists).toBe(true);
    expect((await accept({ token, password: 'Wr0ngPassword' })).status).toBe(401);

    const ok = await accept({ token, password: PASSWORD });
    expect(ok.status).toBe(201);
    expect(ok.body.data.organization.id).toBe(orgB.organizationId);
    expect(ok.body.data.membership.role).toBe('IT_SUPPORT_AGENT');

    const orgs = await api().get(`${V1}/users/me/organizations`).set(bearer(ok.body.data.accessToken));
    expect(orgs.body.data).toHaveLength(2);
  });

  it('switch-organization only works for organizations the user belongs to', async () => {
    const orgA = await registerAccount({ organizationName: 'Org A' });
    const orgB = await registerAccount({ organizationName: 'Org B' });
    const orgC = await registerAccount({ organizationName: 'Org C' });
    await invite(orgB.accessToken, { email: orgA.email, role: 'EMPLOYEE' });
    await accept({ token: lastInvitationToken(orgA.email), password: PASSWORD });

    const loginA = await login(orgA.email);
    expect(loginA.body.data.organization.id).toBe(orgA.organizationId);

    const denied = await api().post(`${V1}/auth/switch-organization`).set(bearer(loginA.body.data.accessToken)).send({ organizationId: orgC.organizationId });
    expect(denied.status).toBe(404);

    const switched = await api().post(`${V1}/auth/switch-organization`).set(bearer(loginA.body.data.accessToken)).send({ organizationId: orgB.organizationId });
    expect(switched.status).toBe(200);
    expect(switched.body.data.membership.role).toBe('EMPLOYEE');
    // old session is revoked, new token is bound to org B
    expect((await api().get(`${V1}/users/me`).set(bearer(loginA.body.data.accessToken))).status).toBe(401);
    const me = await api().get(`${V1}/users/me`).set(bearer(switched.body.data.accessToken));
    expect(me.body.data.organization.id).toBe(orgB.organizationId);
  });

  it('rejects inviting existing active members, foreign teams and teams for employees', async () => {
    const admin = await registerAccount();
    const other = await registerAccount();
    const member = await addMember(admin.organizationId, 'EMPLOYEE');
    expect((await invite(admin.accessToken, { email: member.email, role: 'EMPLOYEE' })).status).toBe(409);

    const foreignTeam = await api().post(`${V1}/teams`).set(bearer(other.accessToken)).send({ name: 'Theirs' });
    expect((await invite(admin.accessToken, { email: uniqueEmail(), role: 'IT_SUPPORT_AGENT', teamIds: [foreignTeam.body.data.id] })).status).toBe(400);

    const myTeam = await api().post(`${V1}/teams`).set(bearer(admin.accessToken)).send({ name: 'Mine' });
    expect((await invite(admin.accessToken, { email: uniqueEmail(), role: 'EMPLOYEE', teamIds: [myTeam.body.data.id] })).status).toBe(400);
  });

  it('agents invited with teams join those teams on acceptance', async () => {
    const admin = await registerAccount();
    const team = await api().post(`${V1}/teams`).set(bearer(admin.accessToken)).send({ name: 'Service Desk' });
    const email = uniqueEmail('agent');
    await invite(admin.accessToken, { email, role: 'IT_SUPPORT_AGENT', teamIds: [team.body.data.id] });
    const res = await accept({ token: lastInvitationToken(email), password: PASSWORD, firstName: 'Ann', lastName: 'Agent' });
    expect(res.status).toBe(201);
    const detail = await api().get(`${V1}/teams/${team.body.data.id}`).set(bearer(admin.accessToken));
    expect(detail.body.data.members.map((m: { user: { email: string } }) => m.user.email)).toEqual([email]);
  });

  it("cannot revoke or resend another organization's invitation (404)", async () => {
    const orgA = await registerAccount();
    const orgB = await registerAccount();
    const inv = await invite(orgB.accessToken, { email: uniqueEmail(), role: 'EMPLOYEE' });
    expect((await api().delete(`${V1}/organizations/current/invitations/${inv.body.data.id}`).set(bearer(orgA.accessToken))).status).toBe(404);
    expect((await api().post(`${V1}/organizations/current/invitations/${inv.body.data.id}/resend`).set(bearer(orgA.accessToken))).status).toBe(404);
    const row = await prisma.invitation.findUniqueOrThrow({ where: { id: inv.body.data.id } });
    expect(row.revokedAt).toBeNull();
  });

  it('new accounts must satisfy the password policy and provide names', async () => {
    const admin = await registerAccount();
    const email = uniqueEmail();
    await invite(admin.accessToken, { email, role: 'EMPLOYEE' });
    const token = lastInvitationToken(email);
    expect((await accept({ token, password: 'weak', firstName: 'A', lastName: 'B' })).status).toBe(400);
    expect((await accept({ token, password: PASSWORD })).status).toBe(400);
    expect((await accept({ token, password: PASSWORD, firstName: 'A', lastName: 'B' })).status).toBe(201);
  });
});
