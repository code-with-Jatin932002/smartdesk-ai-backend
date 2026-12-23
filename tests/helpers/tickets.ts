import { V1, addMember, api, bearer, registerAccount, type TestAccount } from './api.js';

export interface Desk {
  admin: TestAccount;
  agentA: TestAccount; // Network team
  agentC: TestAccount; // Network team
  agentB: TestAccount; // no team
  employee: TestAccount;
  employee2: TestAccount;
  networkTeamId: string;
  otherOrgAdmin: TestAccount;
  otherOrgEmployee: TestAccount;
}

export async function setupDesk(): Promise<Desk> {
  const admin = await registerAccount({ organizationName: 'Acme IT' });
  const [agentA, agentB, agentC, employee, employee2] = await Promise.all([
    addMember(admin.organizationId, 'IT_SUPPORT_AGENT'),
    addMember(admin.organizationId, 'IT_SUPPORT_AGENT'),
    addMember(admin.organizationId, 'IT_SUPPORT_AGENT'),
    addMember(admin.organizationId, 'EMPLOYEE'),
    addMember(admin.organizationId, 'EMPLOYEE'),
  ]);
  const team = await api().post(`${V1}/teams`).set(bearer(admin.accessToken)).send({ name: 'Network' });
  for (const m of [agentA, agentC]) {
    await api().post(`${V1}/teams/${team.body.data.id}/members`).set(bearer(admin.accessToken)).send({ membershipId: m.membershipId });
  }
  const otherOrgAdmin = await registerAccount({ organizationName: 'Globex' });
  const otherOrgEmployee = await addMember(otherOrgAdmin.organizationId, 'EMPLOYEE');
  return { admin, agentA, agentB, agentC, employee, employee2, networkTeamId: team.body.data.id, otherOrgAdmin, otherOrgEmployee };
}

export const T = `${V1}/tickets`;

export async function createTicket(token: string, overrides: Record<string, unknown> = {}) {
  const res = await api()
    .post(T)
    .set(bearer(token))
    .send({ subject: 'Laptop will not boot', description: 'Black screen after the BIOS logo since this morning.', category: 'HARDWARE', ...overrides });
  if (res.status !== 201) throw new Error(`create ticket failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; number: number; ticketNumber: string; status: string; [k: string]: unknown };
}

export const as = (acc: TestAccount) => bearer(acc.accessToken);

// 1x1 PNG
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
// Windows executable header (MZ ... PE)
export const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(58), Buffer.from([0x80, 0, 0, 0]), Buffer.alloc(64), Buffer.from('PE\0\0'), Buffer.alloc(200)]);
