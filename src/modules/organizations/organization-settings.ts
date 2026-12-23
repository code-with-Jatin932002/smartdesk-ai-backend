import { z } from 'zod';

const slaTarget = z
  .object({
    firstResponseMinutes: z.number().int().min(5).max(10_080),
    resolutionMinutes: z.number().int().min(15).max(43_200),
  })
  .strict()
  .refine((v) => v.resolutionMinutes >= v.firstResponseMinutes, {
    message: 'resolutionMinutes must be >= firstResponseMinutes',
    path: ['resolutionMinutes'],
  });

const PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24h)');
const isTimeZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};
const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Working calendar used when sla.businessHoursOnly is true. */
export const businessHoursSchema = z
  .object({
    timezone: z.string().refine(isTimeZone, 'Unknown IANA time zone'),
    /** 0 = Sunday … 6 = Saturday */
    workDays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
    start: hhmm,
    end: hhmm,
    /** Non-working dates (YYYY-MM-DD, in the organization's time zone). */
    holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(366),
  })
  .strict()
  .refine((v) => toMinutes(v.end) > toMinutes(v.start), { message: 'end must be after start', path: ['end'] });

export const ESCALATION_TARGETS = ['ASSIGNEE', 'TEAM', 'ADMINS'] as const;
export const escalationSchema = z
  .object({
    enabled: z.boolean(),
    /** Each level fires once, this many minutes after the resolution SLA was breached. */
    levels: z
      .array(z.object({ afterMinutes: z.number().int().min(0).max(10_080), notify: z.array(z.enum(ESCALATION_TARGETS)).min(1) }).strict())
      .max(5)
      .refine((l) => l.every((x, i) => i === 0 || x.afterMinutes > l[i - 1]!.afterMinutes), { message: 'levels must have increasing afterMinutes' }),
  })
  .strict();

export const remindersSchema = z
  .object({
    /** Remind the requester while a ticket waits for their reply (PENDING). null = off. */
    pendingReplyHours: z.number().int().min(1).max(336).nullable(),
    /** Remind admins/team about tickets nobody picked up. null = off. */
    unassignedMinutes: z.number().int().min(5).max(10_080).nullable(),
  })
  .strict();

export const organizationSettingsSchema = z
  .object({
    sla: z
      .object({
        businessHoursOnly: z.boolean(),
        businessHours: businessHoursSchema,
        /** "SLA approaching" fires when this % of the target time has elapsed. */
        warningThresholdPercent: z.number().int().min(50).max(95),
        escalation: escalationSchema,
        reminders: remindersSchema,
        low: slaTarget,
        medium: slaTarget,
        high: slaTarget,
        critical: slaTarget,
      })
      .strict(),
    ai: z
      .object({
        chatbotEnabled: z.boolean(),
        autoTriageEnabled: z.boolean(),
        resolutionSuggestionsEnabled: z.boolean(),
        autoReplyEnabled: z.boolean(),
        /** Minimum model confidence before AI output is applied automatically. */
        confidenceThreshold: z.number().min(0).max(1),
      })
      .strict(),
  })
  .strict();
export type OrganizationSettings = z.infer<typeof organizationSettingsSchema>;

export const DEFAULT_ORGANIZATION_SETTINGS: OrganizationSettings = {
  sla: {
    // 24x7 by default; enable to measure SLAs in working hours of businessHours.
    businessHoursOnly: false,
    businessHours: { timezone: 'UTC', workDays: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', holidays: [] },
    warningThresholdPercent: 75,
    escalation: {
      enabled: true,
      levels: [
        { afterMinutes: 0, notify: ['ASSIGNEE', 'TEAM'] },
        { afterMinutes: 60, notify: ['ADMINS'] },
      ],
    },
    reminders: { pendingReplyHours: 24, unassignedMinutes: 60 },
    low: { firstResponseMinutes: 480, resolutionMinutes: 4320 },
    medium: { firstResponseMinutes: 240, resolutionMinutes: 1440 },
    high: { firstResponseMinutes: 60, resolutionMinutes: 480 },
    critical: { firstResponseMinutes: 15, resolutionMinutes: 240 },
  },
  ai: {
    chatbotEnabled: true,
    autoTriageEnabled: true,
    resolutionSuggestionsEnabled: true,
    autoReplyEnabled: false,
    confidenceThreshold: 0.75,
  },
};

/** Partial update: any subset of SLA priorities / AI flags. */
export const updateOrganizationSettingsSchema = z
  .object({
    sla: z
      .object({
        businessHoursOnly: z.boolean().optional(),
        businessHours: businessHoursSchema.optional(),
        warningThresholdPercent: z.number().int().min(50).max(95).optional(),
        escalation: escalationSchema.optional(),
        reminders: remindersSchema.optional(),
        ...Object.fromEntries(PRIORITIES.map((p) => [p, slaTarget.optional()])),
      })
      .strict()
      .optional(),
    ai: organizationSettingsSchema.shape.ai.partial().optional(),
  })
  .strict()
  .refine((v) => v.sla !== undefined || v.ai !== undefined, { message: 'Provide sla and/or ai settings' });
export type UpdateOrganizationSettingsInput = z.infer<typeof updateOrganizationSettingsSchema>;

/** Stored JSON may be partial/older: merge onto defaults and validate. */
export function normalizeSettings(stored: unknown): OrganizationSettings {
  const s = (stored && typeof stored === 'object' ? stored : {}) as Partial<OrganizationSettings>;
  const merged = {
    sla: { ...DEFAULT_ORGANIZATION_SETTINGS.sla, ...(s.sla ?? {}) },
    ai: { ...DEFAULT_ORGANIZATION_SETTINGS.ai, ...(s.ai ?? {}) },
  };
  const parsed = organizationSettingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : DEFAULT_ORGANIZATION_SETTINGS;
}

export function applySettingsUpdate(current: OrganizationSettings, update: UpdateOrganizationSettingsInput): OrganizationSettings {
  return organizationSettingsSchema.parse({
    sla: { ...current.sla, ...(update.sla ?? {}) },
    ai: { ...current.ai, ...(update.ai ?? {}) },
  });
}
