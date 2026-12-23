import type { Request } from 'express';
import type { AuthContext, RequestMeta, TenantAuthContext } from '../types/auth.js';
import { AppError } from './app-error.js';

export function getRequestMeta(req: Request): RequestMeta {
  const ua = req.get('user-agent');
  return {
    ...(req.ip ? { ipAddress: req.ip.slice(0, 64) } : {}),
    ...(ua ? { userAgent: ua.slice(0, 512) } : {}),
  };
}

/** Returns the authenticated context or throws 401. Use in handlers behind `authenticate`. */
export function getAuth(req: Request): AuthContext {
  if (!req.auth) throw AppError.unauthorized();
  return req.auth;
}

/** Authenticated context bound to an organization, or 403 for platform-only sessions. */
export function getTenantAuth(req: Request): TenantAuthContext {
  const auth = getAuth(req);
  if (!auth.organizationId || !auth.membershipId || !auth.role) {
    throw AppError.forbidden('This action requires an organization context');
  }
  return auth as TenantAuthContext;
}

/** pino-http request id as a string (undefined if missing). */
export function requestIdOf(req: Request): string | undefined {
  return typeof req.id === 'string' || typeof req.id === 'number' ? String(req.id) : undefined;
}
