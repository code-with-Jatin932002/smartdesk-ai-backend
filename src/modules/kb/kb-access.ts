import type { KbArticleStatus, KbAudience } from '../../generated/prisma/enums.js';
import type { TenantAuthContext } from '../../types/auth.js';
import { TEAM_ELIGIBLE_ROLES } from '../rbac/permissions.js';

/**
 * Who may read which articles (API and chatbot retrieval use the same rule):
 *  - kb:manage (IT_ADMIN): everything, any status.
 *  - IT staff: PUBLISHED, audience ALL or STAFF.
 *  - Employees: PUBLISHED, audience ALL.
 */
export interface KbScope {
  statuses: KbArticleStatus[];
  audiences: KbAudience[];
  canManage: boolean;
}

export function kbScope(auth: TenantAuthContext): KbScope {
  const canManage = auth.permissions.has('kb:manage');
  const staff = TEAM_ELIGIBLE_ROLES.includes(auth.role);
  return {
    canManage,
    statuses: canManage ? ['DRAFT', 'PUBLISHED', 'ARCHIVED'] : ['PUBLISHED'],
    audiences: staff || canManage ? ['ALL', 'STAFF'] : ['ALL'],
  };
}

export function kbScopeWhere(scope: KbScope) {
  return { status: { in: scope.statuses }, audience: { in: scope.audiences } };
}
