import { pgTable, text, boolean, timestamp, index } from 'drizzle-orm/pg-core';

const date = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
export const user = pgTable('koinonia_admin_auth_users', {
  id: text('id').primaryKey(), name: text('name').notNull(), email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').notNull().default(false), image: text('image'),
  createdAt: date('created_at').notNull().defaultNow(), updatedAt: date('updated_at').notNull().defaultNow(),
  role: text('role').notNull().default('breakfast_editor'), banned: boolean('banned').default(false),
  banReason: text('ban_reason'), banExpires: date('ban_expires'),
  mustChangePassword: boolean('must_change_password').notNull().default(true), createdBy: text('created_by'),
});
export const session = pgTable('koinonia_admin_auth_sessions', {
  id: text('id').primaryKey(), token: text('token').notNull().unique(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  expiresAt: date('expires_at').notNull(), createdAt: date('created_at').notNull().defaultNow(),
  updatedAt: date('updated_at').notNull().defaultNow(), ipAddress: text('ip_address'), userAgent: text('user_agent'),
  impersonatedBy: text('impersonated_by'),
}, table => [index('koinonia_admin_auth_sessions_user').on(table.userId)]);
export const account = pgTable('koinonia_admin_auth_accounts', {
  id: text('id').primaryKey(), accountId: text('account_id').notNull(), providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'), refreshToken: text('refresh_token'), idToken: text('id_token'),
  accessTokenExpiresAt: date('access_token_expires_at'), refreshTokenExpiresAt: date('refresh_token_expires_at'),
  scope: text('scope'), password: text('password'),
  createdAt: date('created_at').notNull().defaultNow(), updatedAt: date('updated_at').notNull().defaultNow(),
}, table => [index('koinonia_admin_auth_accounts_user').on(table.userId)]);
export const verification = pgTable('koinonia_admin_auth_verifications', {
  id: text('id').primaryKey(), identifier: text('identifier').notNull(), value: text('value').notNull(),
  expiresAt: date('expires_at').notNull(), createdAt: date('created_at').notNull().defaultNow(),
  updatedAt: date('updated_at').notNull().defaultNow(),
}, table => [index('koinonia_admin_auth_verification_identifier').on(table.identifier)]);
