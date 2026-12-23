import { z } from 'zod';
import { passwordSchema, personNameSchema } from '../../validators/common.js';

export const updateProfileSchema = z
  .object({ firstName: personNameSchema.optional(), lastName: personNameSchema.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update' });
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1, 'Required').max(128), newPassword: passwordSchema })
  .strict();
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
