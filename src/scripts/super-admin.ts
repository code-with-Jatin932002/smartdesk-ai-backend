/**
 * SUPER_ADMIN can never be granted through the HTTP API. Use this CLI on the server:
 *   npm run platform:super-admin -- grant user@example.com
 *   npm run platform:super-admin -- revoke user@example.com
 * The user must already exist (register normally first).
 */
import { prisma } from '../config/prisma.js';
import { recordAudit } from '../modules/audit/audit.service.js';
import { withTransaction } from '../utils/transaction.js';

async function main(): Promise<void> {
  const [command, rawEmail] = process.argv.slice(2);
  const email = rawEmail?.trim().toLowerCase();
  if ((command !== 'grant' && command !== 'revoke') || !email) {
    console.error('Usage: npm run platform:super-admin -- <grant|revoke> <email>');
    process.exitCode = 1;
    return;
  }
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    console.error(`No user with email ${email}`);
    process.exitCode = 1;
    return;
  }
  await withTransaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { platformRole: command === 'grant' ? 'SUPER_ADMIN' : null } });
    await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: 'platform_role_changed' } });
    await recordAudit(tx, {
      action: command === 'grant' ? 'platform.super_admin_granted' : 'platform.super_admin_revoked',
      organizationId: null,
      actorUserId: null,
      targetType: 'user',
      targetId: user.id,
      metadata: { via: 'cli' },
    });
  });
  console.error(`${command === 'grant' ? 'Granted' : 'Revoked'} SUPER_ADMIN for ${email}. Existing sessions were signed out.`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => void prisma.$disconnect());
