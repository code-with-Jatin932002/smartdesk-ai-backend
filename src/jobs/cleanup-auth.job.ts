import { logger } from '../config/logger.js';
import { prisma } from '../config/prisma.js';
import { addDays } from '../utils/duration.js';

/** Removes dead auth rows. Revoked sessions are kept 30 days for auditing. */
export async function cleanupAuthData(now = new Date()): Promise<void> {
  const [tokens, userTokens, sessions, invitations] = await Promise.all([
    prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: addDays(now, -1) } } }),
    prisma.userToken.deleteMany({ where: { OR: [{ expiresAt: { lt: addDays(now, -7) } }, { usedAt: { lt: addDays(now, -7) } }] } }),
    prisma.session.deleteMany({
      where: { OR: [{ expiresAt: { lt: addDays(now, -30) } }, { revokedAt: { lt: addDays(now, -30) } }] },
    }),
    prisma.invitation.deleteMany({ where: { acceptedAt: null, expiresAt: { lt: addDays(now, -30) } } }),
  ]);
  logger.info({ refreshTokens: tokens.count, userTokens: userTokens.count, sessions: sessions.count, invitations: invitations.count }, 'auth cleanup done');
}
