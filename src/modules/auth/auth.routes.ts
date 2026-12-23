import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { authRateLimiter } from '../../middleware/rate-limit.js';
import { requireTrustedOrigin } from '../../middleware/security.js';
import { validate } from '../../middleware/validate.js';
import * as ctrl from './auth.controller.js';
import {
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  sessionIdParamSchema,
  switchOrganizationSchema,
  verifyEmailSchema,
} from './auth.schemas.js';

export const authRouter = Router();

authRouter.post('/register', authRateLimiter, validate({ body: registerSchema }), ctrl.register);
authRouter.post('/login', authRateLimiter, validate({ body: loginSchema }), ctrl.login);

// Cookie-authenticated endpoints get an Origin check (CSRF defence in depth on top of SameSite).
authRouter.post('/refresh', requireTrustedOrigin, ctrl.refresh);
authRouter.post('/logout', requireTrustedOrigin, ctrl.logout);
authRouter.post('/logout-all', authenticate, ctrl.logoutAll);

authRouter.get('/sessions', authenticate, ctrl.listSessions);
authRouter.delete('/sessions/:sessionId', authenticate, validate({ params: sessionIdParamSchema }), ctrl.revokeSession);

authRouter.post('/forgot-password', authRateLimiter, validate({ body: forgotPasswordSchema }), ctrl.forgotPassword);
authRouter.post('/reset-password', authRateLimiter, validate({ body: resetPasswordSchema }), ctrl.resetPassword);

authRouter.post('/verify-email', authRateLimiter, validate({ body: verifyEmailSchema }), ctrl.verifyEmail);
authRouter.post('/resend-verification', authRateLimiter, authenticate, ctrl.resendVerification);

// Organization context changes only through a server-verified membership.
authRouter.post('/switch-organization', authenticate, validate({ body: switchOrganizationSchema }), ctrl.switchOrganization);
