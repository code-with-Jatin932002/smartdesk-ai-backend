import type { RequestHandler } from 'express';
import { prisma } from '../config/prisma.js';
import type { Membership } from '../generated/prisma/client.js';
import { verifyAccessToken } from '../modules/auth/token.service.js';
import { hasPermission, resolvePermissions, type Permission } from '../modules/rbac/permissions.js';
import type { AuthContext } from '../types/auth.js';
import { AppError } from '../utils/app-error.js';

const LAST_USED_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Verifies the Bearer access token AND re-checks the database on every request:
 * session not revoked/expired, user active, organization active, membership ACTIVE.
 * Role, permissions and tenant context are read from the DB, never from the token or client,
 * so deactivation, role changes, logout and password resets take effect immediately.
 */
/**
 * Resolves an access token to an authenticated context, re-checking the database:
 * session not revoked/expired, user active, organization active, membership ACTIVE.
 * Role, permissions and tenant context come from the DB, never from the token or client,
 * so deactivation, role changes, logout and password resets take effect immediately.
 * Shared by the REST middleware and the Socket.IO handshake.
 */
export async function resolveAccessToken(token: string): Promise<{ auth: AuthContext; lastUsedAt: Date } | null> {
  const claims = verifyAccessToken(token);
  if (!claims) return null;
  const session = await prisma.session.findUnique({ where: { id: claims.sid }, include: { user: true, organization: true } });
  const now = new Date();
  if (
    !session ||
    session.revokedAt ||
    session.expiresAt <= now ||
    session.userId !== claims.sub ||
    session.organizationId !== claims.org ||
    !session.user.isActive ||
    (session.organization && !session.organization.isActive)
  ) {
    return null;
  }
  let membership: Membership | null = null;
  if (session.organizationId) {
    membership = await prisma.membership.findUnique({
      where: { organizationId_userId: { organizationId: session.organizationId, userId: session.userId } },
    });
    if (!membership || membership.status !== 'ACTIVE') return null;
  } else if (!session.user.platformRole) {
    // Org-less sessions are only valid for platform administrators.
    return null;
  }
  return {
    lastUsedAt: session.lastUsedAt,
    auth: {
      userId: session.userId,
      sessionId: session.id,
      emailVerified: session.user.emailVerifiedAt !== null,
      platformRole: session.user.platformRole,
      organizationId: session.organizationId,
      membershipId: membership?.id ?? null,
      role: membership?.role ?? null,
      isOwner: membership?.isOwner ?? false,
      permissions: resolvePermissions(membership?.role ?? null, session.user.platformRole),
    },
  };
}

const BEARER = /^Bearer ([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+)$/;

export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.get('authorization');
  const match = header ? BEARER.exec(header) : null;
  if (!match) return next(AppError.unauthorized());
  if (!verifyAccessToken(match[1]!)) return next(AppError.unauthorized('Invalid or expired access token'));

  const resolved = await resolveAccessToken(match[1]!);
  if (!resolved) return next(AppError.unauthorized('Invalid or expired session'));
  req.auth = resolved.auth;

  const now = Date.now();
  if (now - resolved.lastUsedAt.getTime() > LAST_USED_UPDATE_INTERVAL_MS) {
    prisma.session
      .update({ where: { id: resolved.auth.sessionId }, data: { lastUsedAt: new Date(now) } })
      .catch((err: unknown) => req.log.warn({ err }, 'failed to update session lastUsedAt'));
  }
  next();
};

/** Route guard: caller must hold ALL listed permissions. Use after `authenticate`. */
export function requirePermission(...required: Permission[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!hasPermission(req.auth.permissions, ...required)) return next(AppError.forbidden());
    next();
  };
}

/** Route guard: caller must hold AT LEAST ONE of the listed permissions. */
export function requireAnyPermission(...options: Permission[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.auth) return next(AppError.unauthorized());
    if (!options.some((p) => req.auth!.permissions.has(p))) return next(AppError.forbidden());
    next();
  };
}

/** Route guard: the session must be bound to an organization (tenant routes). */
export const requireOrganization: RequestHandler = (req, _res, next) => {
  if (!req.auth) return next(AppError.unauthorized());
  if (!req.auth.organizationId) return next(AppError.forbidden('This action requires an organization context'));
  next();
};

/** For features that require a confirmed email address. */
export const requireVerifiedEmail: RequestHandler = (req, _res, next) => {
  if (!req.auth) return next(AppError.unauthorized());
  if (!req.auth.emailVerified) return next(AppError.forbidden('Please verify your email address first'));
  next();
};
