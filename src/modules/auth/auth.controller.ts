import type { Request, Response } from 'express';
import { getAuth, getRequestMeta } from '../../utils/request.js';
import { sendCreated, sendMessage, sendSuccess } from '../../utils/api-response.js';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './auth.cookies.js';
import type {
  ForgotPasswordInput,
  LoginInput,
  RegisterInput,
  ResetPasswordInput,
  SwitchOrganizationInput,
  VerifyEmailInput,
} from './auth.schemas.js';
import * as authService from './auth.service.js';
import { verifyAccessToken } from './token.service.js';

export async function register(req: Request, res: Response) {
  const result = await authService.register(req.body as RegisterInput, getRequestMeta(req));
  setRefreshCookie(res, result.tokens.refreshToken, result.tokens.refreshExpiresAt);
  sendCreated(res, result.body);
}

export async function login(req: Request, res: Response) {
  const result = await authService.login(req.body as LoginInput, getRequestMeta(req));
  setRefreshCookie(res, result.tokens.refreshToken, result.tokens.refreshExpiresAt);
  sendSuccess(res, result.body);
}

export async function refresh(req: Request, res: Response) {
  try {
    const tokens = await authService.refresh(readRefreshCookie(req));
    setRefreshCookie(res, tokens.refreshToken, tokens.refreshExpiresAt);
    sendSuccess(res, { accessToken: tokens.accessToken, tokenType: 'Bearer', expiresIn: tokens.expiresIn });
  } catch (err) {
    clearRefreshCookie(res);
    throw err;
  }
}

export async function logout(req: Request, res: Response) {
  // Works with just the cookie (access token may already be expired).
  const header = req.get('authorization');
  const claims = header?.startsWith('Bearer ') ? verifyAccessToken(header.slice(7)) : null;
  await authService.logout(readRefreshCookie(req), claims?.sid);
  clearRefreshCookie(res);
  sendMessage(res, 'Logged out');
}

export async function logoutAll(req: Request, res: Response) {
  const count = await authService.logoutAll(getAuth(req));
  clearRefreshCookie(res);
  sendSuccess(res, { message: 'Logged out from all devices', revokedSessions: count });
}

export async function listSessions(req: Request, res: Response) {
  sendSuccess(res, await authService.listSessions(getAuth(req)));
}

export async function revokeSession(req: Request, res: Response) {
  const auth = getAuth(req);
  const { sessionId } = req.params as { sessionId: string };
  await authService.revokeOwnSession(auth, sessionId);
  if (sessionId === auth.sessionId) clearRefreshCookie(res);
  sendMessage(res, 'Session revoked');
}

export async function forgotPassword(req: Request, res: Response) {
  await authService.forgotPassword((req.body as ForgotPasswordInput).email);
  sendMessage(res, 'If an account exists for this email, a password reset link has been sent');
}

export async function resetPassword(req: Request, res: Response) {
  const { token, password } = req.body as ResetPasswordInput;
  await authService.resetPassword(token, password);
  clearRefreshCookie(res);
  sendMessage(res, 'Password has been reset. Please log in with your new password');
}

export async function verifyEmail(req: Request, res: Response) {
  await authService.verifyEmail((req.body as VerifyEmailInput).token);
  sendMessage(res, 'Email verified');
}

export async function resendVerification(req: Request, res: Response) {
  const status = await authService.resendVerification(getAuth(req));
  sendMessage(res, status === 'already_verified' ? 'Email is already verified' : 'Verification email sent');
}

export async function switchOrganization(req: Request, res: Response) {
  const result = await authService.switchOrganization(
    getAuth(req),
    (req.body as SwitchOrganizationInput).organizationId,
    getRequestMeta(req),
  );
  setRefreshCookie(res, result.tokens.refreshToken, result.tokens.refreshExpiresAt);
  sendSuccess(res, result.body);
}
