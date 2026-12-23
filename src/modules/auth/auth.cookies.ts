import type { CookieOptions, Request, Response } from 'express';
import { config } from '../../config/index.js';

const baseOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: config.auth.cookieSecure,
  sameSite: config.auth.cookieSameSite,
  path: config.auth.refreshCookiePath, // only ever sent to /api/v1/auth/*
});

export function setRefreshCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(config.auth.refreshCookieName, token, { ...baseOptions(), expires: expiresAt });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(config.auth.refreshCookieName, baseOptions());
}

export function readRefreshCookie(req: Request): string | undefined {
  const value: unknown = req.cookies?.[config.auth.refreshCookieName];
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}
