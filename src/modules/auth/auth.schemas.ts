import { z } from 'zod';
import {
  emailSchema,
  opaqueTokenSchema,
  organizationNameSchema,
  passwordSchema,
  personNameSchema,
  uuidSchema,
} from '../../validators/common.js';

// .strict() rejects unexpected keys – e.g. a client-supplied organizationId or role.
export const registerSchema = z
  .object({
    organizationName: organizationNameSchema,
    firstName: personNameSchema,
    lastName: personNameSchema,
    email: emailSchema,
    password: passwordSchema,
  })
  .strict();
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z
  .object({
    email: emailSchema,
    // Login does not enforce the password policy (it may have changed since signup).
    password: z.string().min(1, 'Required').max(128),
  })
  .strict();
export type LoginInput = z.infer<typeof loginSchema>;

export const forgotPasswordSchema = z.object({ email: emailSchema }).strict();
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

export const resetPasswordSchema = z.object({ token: opaqueTokenSchema, password: passwordSchema }).strict();
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

export const verifyEmailSchema = z.object({ token: opaqueTokenSchema }).strict();
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;

export const sessionIdParamSchema = z.object({ sessionId: uuidSchema });

export const switchOrganizationSchema = z.object({ organizationId: uuidSchema }).strict();
export type SwitchOrganizationInput = z.infer<typeof switchOrganizationSchema>;
