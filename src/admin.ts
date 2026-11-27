import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Database } from './db.js';

export const adminRoles = ['owner', 'administrator', 'breakfast_editor'] as const;
export type AdminRole = typeof adminRoles[number];
export type Admin = {
  user_id: string; email: string; name: string; role: AdminRole;
  must_change_password: boolean; active: boolean;
};

export function adminPermissions(role: AdminRole) {
  const editorial = ['breakfasts:write', 'breakfasts:schedule'];
  return role === 'breakfast_editor' ? editorial
    : [...editorial, 'breakfasts:publish', 'admins:manage'];
}

export async function findAdmin(pool: Database, id: string): Promise<Admin | undefined> {
  const result = await pool.query('SELECT id AS user_id, email, name, role, must_change_password, NOT COALESCE(banned, false) AS active FROM koinonia_admin_auth_users WHERE id = $1', [id], { retryRead: true });
  return result.rows[0] as Admin | undefined;
}

export function publicAdmin(admin: Admin) {
  return {
    id: admin.user_id, email: admin.email, name: admin.name, role: admin.role,
    mustChangePassword: admin.must_change_password, permissions: adminPermissions(admin.role),
  };
}

export const adminInput = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.email().transform(value => value.toLowerCase()),
  role: z.enum(['administrator', 'breakfast_editor']),
}).strict();

export const newPasswordInput = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(12).max(128),
  revokeOtherSessions: z.boolean().optional(),
}).strict().refine(value => value.currentPassword !== value.newPassword, {
  message: 'Choisissez un mot de passe différent du mot de passe actuel.',
});

export const temporaryPassword = () => randomBytes(24).toString('base64url');
