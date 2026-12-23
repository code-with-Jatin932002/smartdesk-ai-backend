import { z } from 'zod';
import type { NotificationType } from '../../generated/prisma/enums.js';

export const NOTIFICATION_TYPES = [
  'TICKET_CREATED',
  'TICKET_ASSIGNED',
  'TICKET_STATUS_CHANGED',
  'TICKET_COMMENTED',
  'TICKET_RESOLVED',
  'TICKET_REOPENED',
  'SLA_APPROACHING',
  'SLA_BREACHED',
  'TICKET_ESCALATED',
  'REMINDER',
] as const satisfies readonly NotificationType[];

/** Escalations and breaches cannot be muted (operational safety). */
export const UNMUTABLE_TYPES: readonly NotificationType[] = ['SLA_BREACHED', 'TICKET_ESCALATED'];

export const preferencesSchema = z
  .object({
    emailEnabled: z.boolean(),
    mutedTypes: z.array(z.enum(NOTIFICATION_TYPES)).max(NOTIFICATION_TYPES.length),
  })
  .strict();
export type NotificationPreferences = z.infer<typeof preferencesSchema>;

export const updatePreferencesSchema = preferencesSchema
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' })
  .refine((v) => !v.mutedTypes?.some((t) => UNMUTABLE_TYPES.includes(t)), { message: 'SLA breach and escalation notifications cannot be muted', path: ['mutedTypes'] });

export const DEFAULT_PREFERENCES: NotificationPreferences = { emailEnabled: true, mutedTypes: [] };

export function normalizePreferences(stored: unknown): NotificationPreferences {
  const parsed = preferencesSchema.safeParse({ ...DEFAULT_PREFERENCES, ...(stored && typeof stored === 'object' ? stored : {}) });
  return parsed.success ? parsed.data : DEFAULT_PREFERENCES;
}
