import { randomUUID } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { admin } from 'better-auth/plugins';
import { adminAc, userAc } from 'better-auth/plugins/admin/access';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { drizzle } from 'drizzle-orm/neon-http';
import { neon } from '@neondatabase/serverless';
import type { Config } from './config.js';
import * as schema from './admin-auth-schema.js';
import { configureDatabaseTransport } from './db.js';
import { networkFailureCode } from './service-errors.js';

export function createAdminAuth(config: Config) {
  if (!config.ADMIN_AUTH_SECRET) throw new Error('ADMIN_AUTH_SECRET doit être configuré pour l’administration.');
  configureDatabaseTransport();
  return betterAuth({
    appName: 'Koinonia Administration', baseURL: config.API_URL, basePath: '/api/admin/auth',
    secret: config.ADMIN_AUTH_SECRET, trustedOrigins: config.origins,
    database: drizzleAdapter(drizzle(neon(config.DATABASE_URL)), { provider: 'pg', schema, transaction: false }),
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12, maxPasswordLength: 128 },
    session: { expiresIn: 60 * 60 * 12, updateAge: 60 * 60, cookieCache: { enabled: false } },
    user: { additionalFields: {
      mustChangePassword: { type: 'boolean', defaultValue: true, input: false },
      createdBy: { type: 'string', required: false, input: false },
    } },
    advanced: {
      cookiePrefix: 'koinonia-admin-v2', useSecureCookies: config.NODE_ENV === 'production',
      defaultCookieAttributes: { path: '/api/admin', httpOnly: true, sameSite: 'lax' },
      database: { generateId: () => randomUUID() },
    },
    plugins: [admin({ defaultRole: 'breakfast_editor', adminRoles: ['owner', 'administrator'],
      roles: { owner: adminAc, administrator: adminAc, breakfast_editor: userAc, community_admin: userAc, community_animator: userAc } })],
    onAPIError: { throw: true },
    logger: {
      level: 'warn',
      log(level, ...values) {
        const failure = values.find(value => value instanceof Error);
        console.error('Authentification administrative.', { level, networkCode: networkFailureCode(failure) });
      },
    },
  });
}
export type AdminAuth = ReturnType<typeof createAdminAuth>;
