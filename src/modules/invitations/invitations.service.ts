import { config } from '../../config/index.js';
import { prisma } from '../../config/prisma.js';
import type { Invitation, MembershipRole, Prisma } from '../../generated/prisma/client.js';
import { queueMail } from '../../services/mail/mail.service.js';
import { invitationTemplate } from '../../services/mail/templates.js';
import { tenantDb } from '../../services/tenant-db.js';
import type { RequestMeta, TenantAuthContext } from '../../types/auth.js';
import { AppError } from '../../utils/app-error.js';
import { hashToken } from '../../utils/crypto.js';
import { addDays } from '../../utils/duration.js';
import { paginate } from '../../utils/pagination.js';
import { burnPasswordCheck, hashPassword, verifyPassword } from '../../utils/password.js';
import { withTransaction } from '../../utils/transaction.js';
import { passwordSchema } from '../../validators/common.js';
import { recordAudit } from '../audit/audit.service.js';
import { buildAuthResult, type AuthResult } from '../auth/auth.service.js';
import { createSession } from '../auth/session.service.js';
import { newOneTimeToken } from '../auth/token.service.js';
import { TEAM_ELIGIBLE_ROLES } from '../rbac/permissions.js';
import type { AcceptInvitationInput, CreateInvitationInput, ListInvitationsQuery } from './invitations.schemas.js';

const INVALID_INVITATION = 'This invitation is invalid or has expired';

const ROLE_LABELS: Record<MembershipRole, string> = {
  IT_ADMIN: 'IT Admin',
  IT_SUPPORT_AGENT: 'IT Support Agent',
  EMPLOYEE: 'Employee',
};

type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

function statusOf(inv: Invitation, now = new Date()): InvitationStatus {
  if (inv.acceptedAt) return 'accepted';
  if (inv.revokedAt) return 'revoked';
  if (inv.expiresAt <= now) return 'expired';
  return 'pending';
}

function toDto(inv: Invitation) {
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    teamIds: inv.teamIds,
    status: statusOf(inv),
    invitedByUserId: inv.invitedByUserId,
    expiresAt: inv.expiresAt,
    acceptedAt: inv.acceptedAt,
    revokedAt: inv.revokedAt,
    createdAt: inv.createdAt,
  };
}

function statusWhere(status: InvitationStatus | undefined): Prisma.InvitationWhereInput {
  const now = new Date();
  switch (status) {
    case 'pending':
      return { acceptedAt: null, revokedAt: null, expiresAt: { gt: now } };
    case 'accepted':
      return { acceptedAt: { not: null } };
    case 'revoked':
      return { revokedAt: { not: null } };
    case 'expired':
      return { acceptedAt: null, revokedAt: null, expiresAt: { lte: now } };
    default:
      return {};
  }
}

async function sendInvitationEmail(auth: TenantAuthContext, inv: Invitation, rawToken: string) {
  const [org, inviter] = await Promise.all([
    prisma.organization.findUniqueOrThrow({ where: { id: auth.organizationId } }),
    prisma.user.findUniqueOrThrow({ where: { id: auth.userId } }),
  ]);
  const url = `${config.clientUrl}/accept-invitation?token=${encodeURIComponent(rawToken)}`;
  queueMail(
    inv.email,
    invitationTemplate({
      organizationName: org.name,
      inviterName: `${inviter.firstName} ${inviter.lastName}`,
      roleLabel: ROLE_LABELS[inv.role],
      url,
      ttlDays: config.auth.invitationTtlDays,
    }),
  );
}

// ───────────────────────────── admin side ─────────────────────────────

export async function createInvitation(auth: TenantAuthContext, input: CreateInvitationInput, meta: RequestMeta) {
  const db = tenantDb(auth.organizationId);
  const teamIds = [...new Set(input.teamIds)];
  if (teamIds.length) {
    if (!TEAM_ELIGIBLE_ROLES.includes(input.role)) throw AppError.badRequest('Only IT admins and support agents can be added to teams');
    // Team ids from other organizations are invisible here -> rejected.
    if ((await db.team.count({ where: { id: { in: teamIds } } })) !== teamIds.length) throw AppError.badRequest('Unknown team');
  }

  const existingMember = await db.membership.findFirst({ where: { user: { email: input.email }, status: 'ACTIVE' } });
  if (existingMember) throw AppError.conflict('This person is already a member of your organization');

  const token = newOneTimeToken();
  const invitation = await withTransaction(async (tx) => {
    // Only one pending invitation per email and organization.
    await tx.invitation.updateMany({
      where: { organizationId: auth.organizationId, email: input.email, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const inv = await tx.invitation.create({
      data: {
        organizationId: auth.organizationId,
        email: input.email,
        role: input.role,
        teamIds,
        tokenHash: token.hash,
        invitedByUserId: auth.userId,
        expiresAt: addDays(new Date(), config.auth.invitationTtlDays),
      },
    });
    await recordAudit(tx, {
      action: 'member.invited',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'invitation',
      targetId: inv.id,
      metadata: { email: inv.email, role: inv.role, teamIds },
      meta,
    });
    return inv;
  });
  await sendInvitationEmail(auth, invitation, token.raw);
  return toDto(invitation);
}

export async function listInvitations(auth: TenantAuthContext, q: ListInvitationsQuery) {
  const db = tenantDb(auth.organizationId);
  const where = statusWhere(q.status);
  const { items, meta } = await paginate(
    q,
    (page) => db.invitation.findMany({ where, orderBy: { createdAt: 'desc' }, ...page }),
    () => db.invitation.count({ where }),
  );
  return { items: items.map(toDto), meta };
}

async function findInvitation(auth: TenantAuthContext, invitationId: string): Promise<Invitation> {
  const inv = await tenantDb(auth.organizationId).invitation.findFirst({ where: { id: invitationId } });
  if (!inv) throw AppError.notFound('Invitation not found');
  return inv;
}

export async function revokeInvitation(auth: TenantAuthContext, invitationId: string, meta: RequestMeta) {
  const inv = await findInvitation(auth, invitationId);
  if (statusOf(inv) !== 'pending') throw AppError.badRequest('Invitation is no longer pending');
  const updated = await withTransaction(async (tx) => {
    const row = await tx.invitation.update({ where: { id: inv.id }, data: { revokedAt: new Date() } });
    await recordAudit(tx, {
      action: 'member.invitation_revoked',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'invitation',
      targetId: inv.id,
      metadata: { email: inv.email },
      meta,
    });
    return row;
  });
  return toDto(updated);
}

/** Issues a fresh token + expiry (the old link stops working). Allowed for pending or expired invitations. */
export async function resendInvitation(auth: TenantAuthContext, invitationId: string, meta: RequestMeta) {
  const inv = await findInvitation(auth, invitationId);
  const status = statusOf(inv);
  if (status !== 'pending' && status !== 'expired') throw AppError.badRequest('Invitation can no longer be resent');
  const token = newOneTimeToken();
  const updated = await withTransaction(async (tx) => {
    const row = await tx.invitation.update({
      where: { id: inv.id },
      data: { tokenHash: token.hash, expiresAt: addDays(new Date(), config.auth.invitationTtlDays) },
    });
    await recordAudit(tx, {
      action: 'member.invitation_resent',
      organizationId: auth.organizationId,
      actorUserId: auth.userId,
      targetType: 'invitation',
      targetId: inv.id,
      metadata: { email: inv.email },
      meta,
    });
    return row;
  });
  await sendInvitationEmail(auth, updated, token.raw);
  return toDto(updated);
}

// ───────────────────────────── invitee side (public, token-based) ─────────────────────────────

async function loadPendingByToken(rawToken: string) {
  const inv = await prisma.invitation.findUnique({ where: { tokenHash: hashToken(rawToken) }, include: { organization: true } });
  if (!inv || statusOf(inv) !== 'pending' || !inv.organization.isActive) throw AppError.badRequest(INVALID_INVITATION);
  return inv;
}

export async function previewInvitation(rawToken: string) {
  const inv = await loadPendingByToken(rawToken);
  const account = await prisma.user.findUnique({ where: { email: inv.email }, select: { id: true } });
  return {
    organization: { name: inv.organization.name },
    email: inv.email,
    role: inv.role,
    expiresAt: inv.expiresAt,
    accountExists: account !== null,
  };
}

export async function acceptInvitation(input: AcceptInvitationInput, meta: RequestMeta): Promise<AuthResult> {
  const inv = await loadPendingByToken(input.token);
  const existingUser = await prisma.user.findUnique({ where: { email: inv.email } });

  let newPasswordHash: string | null = null;
  if (existingUser) {
    if (!(await verifyPassword(existingUser.passwordHash, input.password))) throw AppError.unauthorized('Invalid email or password');
    if (!existingUser.isActive) throw AppError.forbidden('This account has been deactivated');
  } else {
    await burnPasswordCheck(input.password); // keep timing similar for both branches
    if (!input.firstName || !input.lastName) throw AppError.badRequest('firstName and lastName are required to create your account');
    const parsed = passwordSchema.safeParse(input.password);
    if (!parsed.success) {
      throw AppError.validation(parsed.error.issues.map((i) => ({ path: 'body.password', message: i.message })));
    }
    newPasswordHash = await hashPassword(input.password);
  }

  const { user, membership, tokens } = await withTransaction(async (tx) => {
    // Single use, even under concurrent accepts.
    const claimed = await tx.invitation.updateMany({
      where: { id: inv.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { acceptedAt: new Date() },
    });
    if (claimed.count !== 1) throw AppError.badRequest(INVALID_INVITATION);

    const user =
      existingUser ??
      (await tx.user.create({
        data: {
          email: inv.email,
          passwordHash: newPasswordHash!,
          firstName: input.firstName!,
          lastName: input.lastName!,
          emailVerifiedAt: new Date(), // the invitation email proves ownership
        },
      }));

    const current = await tx.membership.findUnique({
      where: { organizationId_userId: { organizationId: inv.organizationId, userId: user.id } },
    });
    if (current?.status === 'ACTIVE') throw AppError.conflict('You are already a member of this organization');
    const membership = current
      ? await tx.membership.update({ where: { id: current.id }, data: { role: inv.role, status: 'ACTIVE', deactivatedAt: null } })
      : await tx.membership.create({ data: { organizationId: inv.organizationId, userId: user.id, role: inv.role } });

    if (inv.teamIds.length && TEAM_ELIGIBLE_ROLES.includes(inv.role)) {
      const teams = await tx.team.findMany({ where: { id: { in: inv.teamIds }, organizationId: inv.organizationId }, select: { id: true } });
      await tx.teamMember.createMany({
        data: teams.map((t) => ({ organizationId: inv.organizationId, teamId: t.id, membershipId: membership.id })),
        skipDuplicates: true,
      });
    }

    await tx.invitation.update({ where: { id: inv.id }, data: { acceptedUserId: user.id } });
    await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await recordAudit(tx, {
      action: 'member.invitation_accepted',
      organizationId: inv.organizationId,
      actorUserId: user.id,
      targetType: 'membership',
      targetId: membership.id,
      metadata: { invitationId: inv.id, role: inv.role, newAccount: !existingUser },
      meta,
    });
    const tokens = await createSession(tx, { userId: user.id, organizationId: inv.organizationId, meta });
    return { user, membership, tokens };
  });

  return buildAuthResult(user, inv.organization, membership, tokens);
}
