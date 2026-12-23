import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import type { Membership, Organization, User } from '../../generated/prisma/client.js';
import type { UserTokenType } from '../../generated/prisma/enums.js';
import { queueMail } from '../../services/mail/mail.service.js';
import { resetPasswordTemplate, verifyEmailTemplate } from '../../services/mail/templates.js';
import type { AuthContext, RequestMeta } from '../../types/auth.js';
import { recordAudit, recordAuditAsync } from '../audit/audit.service.js';
import { getPlatformSetting } from '../platform/platform-settings.service.js';
import { resolvePermissions } from '../rbac/permissions.js';
import { AppError } from '../../utils/app-error.js';
import { hashToken } from '../../utils/crypto.js';
import { addHours, addMinutes } from '../../utils/duration.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../../utils/password.js';
import { uniqueSlug } from '../../utils/slug.js';
import { withTransaction, type TxClient } from '../../utils/transaction.js';
import { toMembershipDto, toOrganizationDto, toUserDto } from './auth.mappers.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';
import {
  createSession,
  revokeSession,
  revokeUserSessions,
  slidingExpiry,
  type IssuedTokens,
} from './session.service.js';
import { ACCESS_TOKEN_TTL_SECONDS, newOneTimeToken, newRefreshToken, signAccessToken } from './token.service.js';

const INVALID_CREDENTIALS = 'Invalid email or password';
const INVALID_SESSION = 'Invalid or expired session';
const INVALID_LINK = 'This link is invalid or has expired';

export interface AuthResult {
  tokens: IssuedTokens;
  body: {
    user: ReturnType<typeof toUserDto>;
    organization: ReturnType<typeof toOrganizationDto> | null;
    membership: ReturnType<typeof toMembershipDto> | null;
    permissions: string[];
    accessToken: string;
    tokenType: 'Bearer';
    expiresIn: number;
  };
}

// ───────────────────────────── one-time tokens ─────────────────────────────

async function issueOneTimeToken(tx: TxClient, userId: string, type: UserTokenType, expiresAt: Date): Promise<string> {
  // Invalidate any previous unused token of the same type: only the newest link works.
  await tx.userToken.updateMany({ where: { userId, type, usedAt: null }, data: { usedAt: new Date() } });
  const token = newOneTimeToken();
  await tx.userToken.create({ data: { userId, type, tokenHash: token.hash, expiresAt } });
  return token.raw;
}

/** Atomically consumes a valid token (single use even under concurrent requests). */
async function consumeOneTimeToken(tx: TxClient, raw: string, type: UserTokenType) {
  const token = await tx.userToken.findUnique({ where: { tokenHash: hashToken(raw) }, include: { user: true } });
  const now = new Date();
  if (!token || token.type !== type || token.usedAt || token.expiresAt <= now || !token.user.isActive) {
    throw AppError.badRequest(INVALID_LINK);
  }
  const claimed = await tx.userToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: now } });
  if (claimed.count !== 1) throw AppError.badRequest(INVALID_LINK);
  return token;
}

function sendVerificationEmail(user: Pick<User, 'email' | 'firstName'>, rawToken: string) {
  const url = `${config.clientUrl}/verify-email?token=${encodeURIComponent(rawToken)}`;
  queueMail(user.email, verifyEmailTemplate(user.firstName, url, config.auth.emailVerificationTtlHours));
}

// ───────────────────────────── registration / login ─────────────────────────────

export async function register(input: RegisterInput, meta: RequestMeta): Promise<AuthResult> {
  if (!(await getPlatformSetting('registration.enabled'))) {
    throw AppError.forbidden('New registrations are currently disabled');
  }
  const existing = await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } });
  if (existing) throw AppError.conflict('An account with this email already exists');

  const passwordHash = await hashPassword(input.password);

  const result = await withTransaction(async (tx) => {
    const organization = await tx.organization.create({
      data: { name: input.organizationName, slug: uniqueSlug(input.organizationName) },
    });
    const user = await tx.user.create({
      data: { email: input.email, passwordHash, firstName: input.firstName, lastName: input.lastName, lastLoginAt: new Date() },
    });
    const membership = await tx.membership.create({
      data: { organizationId: organization.id, userId: user.id, role: 'IT_ADMIN', isOwner: true },
    });
    await recordAudit(tx, {
      action: 'organization.created',
      organizationId: organization.id,
      actorUserId: user.id,
      targetType: 'organization',
      targetId: organization.id,
      metadata: { name: organization.name },
      meta,
    });
    const tokens = await createSession(tx, { userId: user.id, organizationId: organization.id, meta });
    const verificationToken = await issueOneTimeToken(
      tx,
      user.id,
      'EMAIL_VERIFICATION',
      addHours(new Date(), config.auth.emailVerificationTtlHours),
    );
    return { organization, user, membership, tokens, verificationToken };
  });

  sendVerificationEmail(result.user, result.verificationToken);
  logger.info({ userId: result.user.id, organizationId: result.organization.id }, 'user registered');

  return buildAuthResult(result.user, result.organization, result.membership, result.tokens);
}

export async function login(input: LoginInput, meta: RequestMeta): Promise<AuthResult> {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!user) {
    await burnPasswordCheck(input.password); // equalise timing for unknown emails
    throw AppError.unauthorized(INVALID_CREDENTIALS);
  }
  if (!(await verifyPassword(user.passwordHash, input.password))) {
    logger.warn({ userId: user.id }, 'failed login');
    throw AppError.unauthorized(INVALID_CREDENTIALS);
  }
  if (!user.isActive) throw AppError.forbidden('This account has been deactivated');

  // Organization context comes only from the user's own ACTIVE membership.
  const membership = await prisma.membership.findFirst({
    where: { userId: user.id, status: 'ACTIVE', organization: { isActive: true } },
    include: { organization: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!membership && !user.platformRole) {
    throw AppError.forbidden('Your account has been deactivated in your organization');
  }

  const organization = membership?.organization ?? null;
  const tokens = await withTransaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    return createSession(tx, { userId: user.id, organizationId: organization?.id ?? null, meta });
  });
  logger.info({ userId: user.id, organizationId: organization?.id ?? null, sessionId: tokens.sessionId }, 'user logged in');
  return buildAuthResult(user, organization, membership, tokens);
}

/**
 * Moves the caller into another organization they are an ACTIVE member of.
 * The current session is revoked and a new one is issued for the target organization.
 * Membership is verified server-side; a foreign organization id is indistinguishable from a missing one.
 */
export async function switchOrganization(auth: AuthContext, organizationId: string, meta: RequestMeta): Promise<AuthResult> {
  const membership = await prisma.membership.findFirst({
    where: { userId: auth.userId, organizationId, status: 'ACTIVE', organization: { isActive: true } },
    include: { organization: true, user: true },
  });
  if (!membership) throw AppError.notFound('Organization not found');
  const tokens = await withTransaction(async (tx) => {
    await revokeSession(auth.sessionId, 'switched_organization', tx);
    return createSession(tx, { userId: auth.userId, organizationId, meta });
  });
  return buildAuthResult(membership.user, membership.organization, membership, tokens);
}

export function buildAuthResult(
  user: User,
  organization: Organization | null,
  membership: Membership | null,
  tokens: IssuedTokens,
): AuthResult {
  return {
    tokens,
    body: {
      user: toUserDto(user),
      organization: organization ? toOrganizationDto(organization) : null,
      membership: membership ? toMembershipDto(membership) : null,
      permissions: [...resolvePermissions(membership?.role ?? null, user.platformRole)],
      accessToken: tokens.accessToken,
      tokenType: 'Bearer',
      expiresIn: tokens.expiresIn,
    },
  };
}

// ───────────────────────────── refresh rotation ─────────────────────────────

/**
 * Rotates a refresh token. Each token is single-use: presenting an already-used token
 * means it was stolen or replayed, so the entire session (token family) is revoked.
 */
export async function refresh(rawToken: string | undefined): Promise<IssuedTokens> {
  if (!rawToken) throw AppError.unauthorized(INVALID_SESSION);

  const token = await prisma.refreshToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    include: { session: { include: { user: true, organization: true } } },
  });
  if (!token) throw AppError.unauthorized(INVALID_SESSION);

  const { session } = token;
  const now = new Date();

  if (token.usedAt) {
    await revokeSession(session.id, 'refresh_token_reuse');
    recordAuditAsync({
      action: 'auth.refresh_token_reuse',
      organizationId: session.organizationId,
      actorUserId: session.userId,
      targetType: 'session',
      targetId: session.id,
    });
    logger.warn({ userId: session.userId, sessionId: session.id }, 'SECURITY: refresh token reuse detected – session revoked');
    throw AppError.unauthorized(INVALID_SESSION);
  }
  if (session.revokedAt || session.expiresAt <= now || token.expiresAt <= now) {
    throw AppError.unauthorized(INVALID_SESSION);
  }

  const membership = session.organizationId
    ? await prisma.membership.findUnique({
        where: { organizationId_userId: { organizationId: session.organizationId, userId: session.userId } },
      })
    : null;
  const orgAccessOk = session.organizationId
    ? session.organization?.isActive === true && membership?.status === 'ACTIVE'
    : session.user.platformRole !== null;
  if (!session.user.isActive || !orgAccessOk) {
    await revokeSession(session.id, 'access_revoked');
    throw AppError.unauthorized(INVALID_SESSION);
  }

  const next = newRefreshToken();
  const expiresAt = slidingExpiry(session.createdAt, now);

  await withTransaction(async (tx) => {
    // Conditional claim: if a concurrent request already used this token, treat it as reuse.
    const claimed = await tx.refreshToken.updateMany({ where: { id: token.id, usedAt: null }, data: { usedAt: now } });
    if (claimed.count !== 1) throw new ReuseRace();
    await tx.refreshToken.create({ data: { sessionId: session.id, tokenHash: next.hash, expiresAt } });
    await tx.session.update({ where: { id: session.id }, data: { lastUsedAt: now, expiresAt } });
  }).catch(async (err: unknown) => {
    if (err instanceof ReuseRace) {
      await revokeSession(session.id, 'refresh_token_reuse');
      logger.warn({ userId: session.userId, sessionId: session.id }, 'SECURITY: concurrent refresh token reuse – session revoked');
      throw AppError.unauthorized(INVALID_SESSION);
    }
    throw err;
  });

  return {
    accessToken: signAccessToken({ sub: session.userId, sid: session.id, org: session.organizationId }),
    refreshToken: next.raw,
    refreshExpiresAt: expiresAt,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    sessionId: session.id,
  };
}

class ReuseRace extends Error {}

// ───────────────────────────── logout / sessions ─────────────────────────────

/** Revokes the session owning this refresh token. Idempotent; unknown tokens are ignored. */
export async function logout(rawToken: string | undefined, sessionId?: string): Promise<void> {
  if (sessionId) await revokeSession(sessionId, 'logout');
  if (!rawToken) return;
  const token = await prisma.refreshToken.findUnique({ where: { tokenHash: hashToken(rawToken) }, select: { sessionId: true } });
  if (token) await revokeSession(token.sessionId, 'logout');
}

export async function logoutAll(auth: AuthContext): Promise<number> {
  return revokeUserSessions(auth.userId, 'logout_all');
}

export async function listSessions(auth: AuthContext) {
  const sessions = await prisma.session.findMany({
    where: { userId: auth.userId, revokedAt: null, expiresAt: { gt: new Date() } },
    include: { organization: { select: { id: true, name: true } } },
    orderBy: { lastUsedAt: 'desc' },
  });
  return sessions.map((s) => ({
    id: s.id,
    current: s.id === auth.sessionId,
    organization: s.organization,
    userAgent: s.userAgent,
    ipAddress: s.ipAddress,
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    expiresAt: s.expiresAt,
  }));
}

/** Revokes one of the caller's own sessions. Someone else's session id behaves as not found. */
export async function revokeOwnSession(auth: AuthContext, sessionId: string): Promise<void> {
  const result = await prisma.session.updateMany({
    where: { id: sessionId, userId: auth.userId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: 'user_revoked' },
  });
  if (result.count === 0) throw AppError.notFound('Session not found');
}

// ───────────────────────────── password reset ─────────────────────────────

/** Always succeeds from the caller's perspective, so it cannot be used to discover accounts. */
export async function forgotPassword(email: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.isActive) return;
  const raw = await withTransaction((tx) =>
    issueOneTimeToken(tx, user.id, 'PASSWORD_RESET', addMinutes(new Date(), config.auth.passwordResetTtlMinutes)),
  );
  const url = `${config.clientUrl}/reset-password?token=${encodeURIComponent(raw)}`;
  queueMail(user.email, resetPasswordTemplate(user.firstName, url, config.auth.passwordResetTtlMinutes));
  logger.info({ userId: user.id }, 'password reset requested');
}

export async function resetPassword(rawToken: string, newPassword: string): Promise<void> {
  const passwordHash = await hashPassword(newPassword);
  const userId = await withTransaction(async (tx) => {
    const token = await consumeOneTimeToken(tx, rawToken, 'PASSWORD_RESET');
    await tx.user.update({
      where: { id: token.userId },
      // Receiving the reset email proves ownership of the address.
      data: { passwordHash, emailVerifiedAt: token.user.emailVerifiedAt ?? new Date() },
    });
    await tx.userToken.updateMany({ where: { userId: token.userId, type: 'PASSWORD_RESET', usedAt: null }, data: { usedAt: new Date() } });
    await revokeUserSessions(token.userId, 'password_reset', {}, tx);
    await recordAudit(tx, {
      action: 'auth.password_reset',
      organizationId: null,
      actorUserId: token.userId,
      targetType: 'user',
      targetId: token.userId,
    });
    return token.userId;
  });
  logger.info({ userId }, 'password reset completed – all sessions revoked');
}

// ───────────────────────────── email verification ─────────────────────────────

export async function verifyEmail(rawToken: string): Promise<void> {
  await withTransaction(async (tx) => {
    const token = await consumeOneTimeToken(tx, rawToken, 'EMAIL_VERIFICATION');
    if (!token.user.emailVerifiedAt) {
      await tx.user.update({ where: { id: token.userId }, data: { emailVerifiedAt: new Date() } });
    }
  });
}

export async function resendVerification(auth: AuthContext): Promise<'sent' | 'already_verified'> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
  if (user.emailVerifiedAt) return 'already_verified';
  const raw = await withTransaction((tx) =>
    issueOneTimeToken(tx, user.id, 'EMAIL_VERIFICATION', addHours(new Date(), config.auth.emailVerificationTtlHours)),
  );
  sendVerificationEmail(user, raw);
  return 'sent';
}

// ───────────────────────────── change password ─────────────────────────────

export async function changePassword(auth: AuthContext, currentPassword: string, newPassword: string): Promise<void> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
  if (!(await verifyPassword(user.passwordHash, currentPassword))) {
    throw AppError.badRequest('Current password is incorrect');
  }
  if (currentPassword === newPassword) throw AppError.badRequest('New password must be different');
  const passwordHash = await hashPassword(newPassword);
  await withTransaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { passwordHash } });
    await revokeUserSessions(user.id, 'password_changed', { exceptSessionId: auth.sessionId }, tx);
  });
}
