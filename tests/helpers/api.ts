import request from 'supertest';
import type { Response } from 'supertest';
import { createApp } from '../../src/app.js';
import { config } from '../../src/config/index.js';
import { prisma } from '../../src/config/prisma.js';
import type { MembershipRole } from '../../src/generated/prisma/enums.js';
import { testMailControl, testOutbox } from '../../src/services/mail/mail.service.js';
import { hashPassword } from '../../src/utils/password.js';

export const app = createApp();
export const api = () => request(app);
export const V1 = config.apiPrefix;
export const COOKIE = config.auth.refreshCookieName;

export const PASSWORD = 'Str0ngPassw0rd!';

let counter = 0;
export const uniqueEmail = (prefix = 'user') => `${prefix}.${Date.now()}.${++counter}@example.com`;

/** Returns "sd_rt=<value>" from a response's Set-Cookie header, or undefined. */
export function refreshCookieFrom(res: Response): string | undefined {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  const cookie = raw?.find((c) => c.startsWith(`${COOKIE}=`));
  if (!cookie) return undefined;
  const pair = cookie.split(';')[0]!;
  return pair.endsWith('=') ? undefined : pair;
}

export function rawSetCookie(res: Response): string | undefined {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  return raw?.find((c) => c.startsWith(`${COOKIE}=`));
}

export interface TestAccount {
  accessToken: string;
  cookie: string;
  userId: string;
  organizationId: string;
  membershipId: string;
  email: string;
}

export async function registerAccount(overrides: Partial<{ email: string; organizationName: string; password: string }> = {}): Promise<TestAccount> {
  const email = overrides.email ?? uniqueEmail('owner');
  const res = await api()
    .post(`${V1}/auth/register`)
    .send({
      organizationName: overrides.organizationName ?? 'Acme IT',
      firstName: 'Olivia',
      lastName: 'Owner',
      email,
      password: overrides.password ?? PASSWORD,
    });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    accessToken: res.body.data.accessToken,
    cookie: refreshCookieFrom(res)!,
    userId: res.body.data.user.id,
    organizationId: res.body.data.organization.id,
    membershipId: res.body.data.membership.id,
    email,
  };
}

export async function login(email: string, password = PASSWORD) {
  return api().post(`${V1}/auth/login`).send({ email, password });
}

/** Adds a user to an existing org directly (no invite flow yet) and logs them in. */
export async function addMember(organizationId: string, role: MembershipRole = 'EMPLOYEE'): Promise<TestAccount> {
  const email = uniqueEmail(role.toLowerCase());
  const user = await prisma.user.create({
    data: { email, passwordHash: await hashPassword(PASSWORD), firstName: 'Mia', lastName: 'Member', emailVerifiedAt: new Date() },
  });
  const membership = await prisma.membership.create({ data: { organizationId, userId: user.id, role } });
  const res = await login(email);
  if (res.status !== 200) throw new Error(`member login failed: ${res.status}`);
  return {
    accessToken: res.body.data.accessToken,
    cookie: refreshCookieFrom(res)!,
    userId: user.id,
    organizationId,
    membershipId: membership.id,
    email,
  };
}

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export function lastMailTokenFor(email: string, path: 'verify-email' | 'reset-password'): string {
  const mail = [...testOutbox].reverse().find((m) => m.to === email && m.text.includes(`/${path}?token=`));
  if (!mail) throw new Error(`no ${path} mail for ${email}`);
  const match = new RegExp(`/${path}\\?token=([A-Za-z0-9_-]+)`).exec(mail.text);
  return decodeURIComponent(match![1]!);
}

export function clearOutbox(): void {
  testOutbox.length = 0;
  testMailControl.failNext = 0;
}

/** Creates a SUPER_ADMIN (no organization unless withOrganization) and logs in. */
export async function createSuperAdmin(options: { withOrganization?: boolean; verified?: boolean } = {}) {
  if (options.withOrganization) {
    const acc = await registerAccount({ organizationName: 'Platform HQ' });
    await prisma.user.update({ where: { id: acc.userId }, data: { platformRole: 'SUPER_ADMIN', emailVerifiedAt: new Date() } });
    const res = await login(acc.email);
    return { ...acc, accessToken: res.body.data.accessToken as string, cookie: refreshCookieFrom(res)! };
  }
  const email = uniqueEmail('root');
  const user = await prisma.user.create({
    data: {
      email,
      passwordHash: await hashPassword(PASSWORD),
      firstName: 'Sam',
      lastName: 'Super',
      platformRole: 'SUPER_ADMIN',
      emailVerifiedAt: options.verified === false ? null : new Date(),
    },
  });
  const res = await login(email);
  if (res.status !== 200) throw new Error(`super admin login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { accessToken: res.body.data.accessToken as string, cookie: refreshCookieFrom(res)!, userId: user.id, email, body: res.body.data };
}

export function lastInvitationToken(email: string): string {
  const mail = [...testOutbox].reverse().find((m) => m.to === email && m.text.includes('/accept-invitation?token='));
  if (!mail) throw new Error(`no invitation mail for ${email}`);
  return decodeURIComponent(/\/accept-invitation\?token=([A-Za-z0-9_-]+)/.exec(mail.text)![1]!);
}
