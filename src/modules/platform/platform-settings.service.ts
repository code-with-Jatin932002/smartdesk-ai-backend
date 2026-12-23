import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import type { RequestMeta } from '../../types/auth.js';
import { withTransaction } from '../../utils/transaction.js';
import { recordAudit } from '../audit/audit.service.js';

/** Allow-listed global settings. Unknown keys can never be written. */
export const platformSettingsSchema = z
  .object({
    'registration.enabled': z.boolean(),
    'ai.defaultProvider': z.enum(['groq', 'gemini']),
    'announcement.banner': z.string().trim().max(300).nullable(),
  })
  .strict();
export type PlatformSettings = z.infer<typeof platformSettingsSchema>;
export type PlatformSettingKey = keyof PlatformSettings;

export const PLATFORM_SETTING_DEFAULTS: PlatformSettings = {
  'registration.enabled': true,
  'ai.defaultProvider': 'groq',
  'announcement.banner': null,
};

export const updatePlatformSettingsSchema = platformSettingsSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one setting' });

export async function getPlatformSettings(): Promise<PlatformSettings> {
  const rows = await prisma.platformSetting.findMany();
  const merged: Record<string, unknown> = { ...PLATFORM_SETTING_DEFAULTS };
  for (const row of rows) if (row.key in PLATFORM_SETTING_DEFAULTS) merged[row.key] = row.value;
  const parsed = platformSettingsSchema.safeParse(merged);
  return parsed.success ? parsed.data : PLATFORM_SETTING_DEFAULTS;
}

export async function getPlatformSetting<K extends PlatformSettingKey>(key: K): Promise<PlatformSettings[K]> {
  return (await getPlatformSettings())[key];
}

export async function updatePlatformSettings(actorUserId: string, input: Partial<PlatformSettings>, meta: RequestMeta) {
  await withTransaction(async (tx) => {
    for (const [key, value] of Object.entries(input)) {
      await tx.platformSetting.upsert({
        where: { key },
        create: { key, value: value as never, updatedById: actorUserId },
        update: { value: value as never, updatedById: actorUserId },
      });
    }
    await recordAudit(tx, {
      action: 'platform.settings_updated',
      organizationId: null,
      actorUserId,
      targetType: 'platform_settings',
      metadata: { changes: input as Record<string, string | boolean | null> },
      meta,
    });
  });
  return getPlatformSettings();
}
