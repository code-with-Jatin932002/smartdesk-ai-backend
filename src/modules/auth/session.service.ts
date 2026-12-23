import { config } from '../../config/index.js';
import { prisma } from '../../config/prisma.js';
import type { RequestMeta } from '../../types/auth.js';
import { addDays } from '../../utils/duration.js';
import type { TxClient } from '../../utils/transaction.js';
import { ACCESS_TOKEN_TTL_SECONDS, newRefreshToken, signAccessToken } from './token.service.js';

/** Absolute cap on a session's life, no matter how often it is refreshed. */
export const SESSION_MAX_LIFETIME_DAYS = 30;

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
  expiresIn: number;
  sessionId: string;
}

export function slidingExpiry(sessionCreatedAt: Date, now = new Date()): Date {
  const sliding = addDays(now, config.auth.refreshTtlDays);
  const absolute = addDays(sessionCreatedAt, SESSION_MAX_LIFETIME_DAYS);
  return sliding < absolute ? sliding : absolute;
}

/** Creates a session (= refresh-token family) and its first refresh token. */
export async function createSession(
  tx: TxClient,
  params: { userId: string; organizationId: string | null; meta: RequestMeta },
): Promise<IssuedTokens> {
  const now = new Date();
  const expiresAt = slidingExpiry(now, now);
  const session = await tx.session.create({
    data: {
      userId: params.userId,
      organizationId: params.organizationId,
      expiresAt,
      lastUsedAt: now,
      userAgent: params.meta.userAgent ?? null,
      ipAddress: params.meta.ipAddress ?? null,
    },
  });
  const refresh = newRefreshToken();
  await tx.refreshToken.create({ data: { sessionId: session.id, tokenHash: refresh.hash, expiresAt } });
  return {
    accessToken: signAccessToken({ sub: params.userId, sid: session.id, org: params.organizationId }),
    refreshToken: refresh.raw,
    refreshExpiresAt: expiresAt,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    sessionId: session.id,
  };
}

export async function revokeSession(sessionId: string, reason: string, db: TxClient = prisma): Promise<void> {
  await db.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: reason } });
}

export async function revokeUserSessions(
  userId: string,
  reason: string,
  options: { exceptSessionId?: string; organizationId?: string } = {},
  db: TxClient = prisma,
): Promise<number> {
  const result = await db.session.updateMany({
    where: {
      userId,
      revokedAt: null,
      ...(options.organizationId ? { organizationId: options.organizationId } : {}),
      ...(options.exceptSessionId ? { id: { not: options.exceptSessionId } } : {}),
    },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count;
}
