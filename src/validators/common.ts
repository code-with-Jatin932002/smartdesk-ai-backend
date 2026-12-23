import { z } from 'zod';

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email is too long')
  .pipe(z.email('Invalid email address'));

/** 8–128 chars, at least one letter and one number. */
export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .regex(/[A-Za-z]/, 'Password must contain a letter')
  .regex(/\d/, 'Password must contain a number');

export const personNameSchema = z.string().trim().min(1, 'Required').max(80, 'Too long');

export const organizationNameSchema = z.string().trim().min(2, 'Too short').max(120, 'Too long');

/** Opaque tokens from emails / cookies (base64url). */
export const opaqueTokenSchema = z
  .string()
  .min(20)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/, 'Invalid token');

export const uuidSchema = z.uuid('Invalid id');

export const idParamSchema = z.object({ id: uuidSchema });
