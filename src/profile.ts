import { z } from 'zod';
import type { Database } from './db.js';

export const periods = ['Aujourd’hui', '7 derniers jours', '14 derniers jours', '30 derniers jours'] as const;
const optionalText = z.string().trim().max(120);
export const profileSchema = z.object({
  displayName: optionalText.optional(),
  email: z.string().trim().max(160).optional(),
  phone: z.string().trim().max(32), country: optionalText, city: optionalText, church: optionalText,
  noChurch: z.boolean(),
  interests: z.array(z.enum(['Prière', 'Foi', 'Vie chrétienne', 'Famille', 'Croissance spirituelle'])).max(5),
  period: z.enum(periods),
  requestedGroups: z.array(z.string().trim().min(1).max(80)).max(20),
  breakfastNotifications: z.boolean(), communityNotifications: z.boolean(),
  onboardingStep: z.number().int().min(0).max(5),
}).strict();
export const defaultProfile = {
  displayName: '', email: '', phone: '', country: '', city: '', church: '', noChurch: false,
  interests: [] as string[], period: periods[0], requestedGroups: [] as string[],
  breakfastNotifications: true, communityNotifications: true, status: 'active' as const,
};

export async function getProfile(pool: Database, userId: string, _baseURL: string) {
  const result = await pool.query(
    'SELECT data, onboarding_step, onboarding_completed_at, display_name, email, status FROM koinonia_profiles WHERE user_id = $1',
    [userId],
  );
  const row = result.rows[0];
  return {
    ...defaultProfile,
    ...row?.data,
    ...(row?.display_name ? { displayName: row.display_name } : {}),
    ...(row?.email ? { email: row.email } : {}),
    status: row?.status === 'suspended' ? 'suspended' : 'active',
    avatarKey: undefined,
    onboardingStep: row?.onboarding_step ?? 0,
    onboardingCompleted: Boolean(row?.onboarding_completed_at),
    photo: row?.data?.avatarKey ? `/api/me/avatar?v=${encodeURIComponent(row.data.avatarKey)}` : null,
  };
}

export async function saveProfile(pool: Database, userId: string, input: z.infer<typeof profileSchema>) {
  const { onboardingStep, displayName, email, ...data } = input;
  if (data.noChurch) data.church = '';
  data.interests = [...new Set(data.interests)];
  data.requestedGroups = [...new Set(data.requestedGroups)];
  await pool.query(
    `INSERT INTO koinonia_profiles (user_id, display_name, email, data, onboarding_step, onboarding_completed_at)
     VALUES ($1, COALESCE(NULLIF($4, ''), ''), COALESCE(NULLIF($5, ''), ''), $2::jsonb, $3::smallint, CASE WHEN $3::smallint = 5 THEN now() ELSE NULL END)
     ON CONFLICT (user_id) DO UPDATE SET
       display_name = CASE WHEN NULLIF($4, '') IS NOT NULL THEN $4 ELSE koinonia_profiles.display_name END,
       email = CASE WHEN NULLIF($5, '') IS NOT NULL THEN $5 ELSE koinonia_profiles.email END,
       data = koinonia_profiles.data || EXCLUDED.data,
       onboarding_step = GREATEST(koinonia_profiles.onboarding_step, EXCLUDED.onboarding_step),
       onboarding_completed_at = COALESCE(koinonia_profiles.onboarding_completed_at, EXCLUDED.onboarding_completed_at),
       updated_at = now()`,
    [userId, JSON.stringify(data), onboardingStep, displayName?.trim() ?? '', email?.trim().toLowerCase() ?? ''],
  );

  // Crée les demandes d'adhésion en attente pour les communautés choisies lors de l'onboarding.
  if (data.requestedGroups.length > 0) {
    try {
      await pool.query(
        `INSERT INTO koinonia_community_members (community_id, user_id, status)
         SELECT c.id, $1, 'pending'
         FROM koinonia_communities c
         WHERE c.status = 'active'
           AND c.id = ANY($2::text[])
           AND NOT EXISTS (
             SELECT 1 FROM koinonia_profiles p WHERE p.user_id = $1 AND p.status = 'suspended'
           )
         ON CONFLICT (community_id, user_id) DO NOTHING`,
        [userId, data.requestedGroups],
      );
    } catch (error) {
      if ((error as { code?: string })?.code !== '42P01') throw error;
    }
  }
}
