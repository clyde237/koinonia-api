import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Database } from './db.js';

export const assignableAdminRoles = ['administrator', 'breakfast_editor', 'community_admin', 'community_animator'] as const;
export const adminRoles = ['owner', ...assignableAdminRoles] as const;
export type AdminRole = typeof adminRoles[number];
export type Admin = {
  user_id: string; email: string; name: string; role: AdminRole;
  must_change_password: boolean; active: boolean;
};

const breakfastPermissions = ['breakfasts:write', 'breakfasts:schedule', 'breakfasts:publish', 'breakfasts:share'];
const animationPermissions = ['communities:write', 'events:write'];
const communityPermissions = [...animationPermissions, 'communities:edit', 'events:delete'];
const platformPermissions = [
  ...breakfastPermissions, ...communityPermissions,
  'admins:manage', 'communities:manage', 'members:manage', 'events:feature',
];
const permissionsByRole: Record<AdminRole, string[]> = {
  owner: platformPermissions,
  administrator: platformPermissions,
  breakfast_editor: breakfastPermissions,
  community_admin: communityPermissions,
  community_animator: animationPermissions,
};

export function adminPermissions(role: AdminRole): readonly string[] {
  return Object.hasOwn(permissionsByRole, role) ? permissionsByRole[role] : [];
}

export function isScopedCommunityRole(role: AdminRole) {
  return role === 'community_admin' || role === 'community_animator';
}

export async function findAdmin(pool: Database, id: string): Promise<Admin | undefined> {
  const result = await pool.query('SELECT id AS user_id, email, name, role, must_change_password, NOT COALESCE(banned, false) AS active FROM koinonia_admin_auth_users WHERE id = $1', [id], { retryRead: true });
  const admin = result.rows[0] as Admin | undefined;
  return admin && Object.hasOwn(permissionsByRole, admin.role) ? admin : undefined;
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
  role: z.enum(assignableAdminRoles),
  communityIds: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
}).strict().refine(input => !input.communityIds?.length || isScopedCommunityRole(input.role));

export const newPasswordInput = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(12).max(128),
  revokeOtherSessions: z.boolean().optional(),
}).strict().refine(value => value.currentPassword !== value.newPassword, {
  message: 'Choisissez un mot de passe différent du mot de passe actuel.',
});

export const temporaryPassword = () => randomBytes(24).toString('base64url');
