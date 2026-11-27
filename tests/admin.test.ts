import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { adminPermissions, assignableAdminRoles } from '../src/admin.js';

const config = { origins: ['http://localhost:5173'], API_URL: 'http://localhost:3000', NODE_ENV: 'test', DATA_DIR: '/tmp' } as Parameters<typeof createApp>[0]['config'];
const headers = { Origin: 'http://localhost:5173', 'Content-Type': 'application/json' };
function fixture(role = 'administrator', mustChange = false) {
  const changes: string[] = [];
  const admin = { user_id: 'admin-id', email: 'test@example.invalid', name: 'Test', role, active: true, must_change_password: mustChange };
  let authenticated = true, accepted = true;
  const pool = { async query(sql: string) {
    changes.push(sql); if (sql.startsWith('UPDATE')) admin.must_change_password = false;
    return { rows: role === 'member' ? [] : [admin], rowCount: 1 };
  } } as unknown as Parameters<typeof createApp>[0]['pool'];
  const auth = {
    api: {
      async getSession() { return authenticated ? { user: { id: 'admin-id' } } : null; },
      async createUser({ body }: { body: { role: typeof assignableAdminRoles[number] } }) { assert.ok(assignableAdminRoles.includes(body.role)); return { user: { id: 'new-editor' } }; },
    },
    async handler() { return Response.json(accepted ? { status: true } : { code: 'INVALID_PASSWORD' }, { status: accepted ? 200 : 400 }); },
  } as unknown as NonNullable<Parameters<typeof createApp>[0]['adminAuth']>;
  return { app: createApp({ config, pool, adminAuth: auth, verifyIdentity: async () => 'mobile-user-id' }), changes,
    signedOut() { authenticated = false; }, rejectPassword() { accepted = false; } };
}

test('an editor cannot manage administrative accounts', async () => {
  assert.equal((await fixture('breakfast_editor').app.request('/api/admin/users', { headers })).status, 403);
  assert.deepEqual(adminPermissions('breakfast_editor'), ['breakfasts:write', 'breakfasts:schedule', 'breakfasts:publish', 'breakfasts:share']);
});
test('first login blocks management until password change', async () => {
  const { app } = fixture('administrator', true);
  assert.equal((await (await app.request('/api/admin/me', { headers })).json()).mustChangePassword, true);
  assert.equal((await app.request('/api/admin/users', { headers })).status, 403);
});
test('a mobile bearer token cannot replace an administrator session', async () => {
  const f = fixture(); f.signedOut();
  assert.equal((await f.app.request('/api/admin/me', { headers: { ...headers, Authorization: 'Bearer valid-mobile-token' } })).status, 401);
});
test('untrusted origins, signup and native administrative endpoints are rejected', async () => {
  const { app } = fixture();
  assert.equal((await app.request('/api/admin/auth/sign-in/email', { method: 'POST', headers: { ...headers, Origin: 'https://foreign.test' }, body: '{}' })).status, 403);
  for (const path of ['/sign-up/email', '/admin/create-user', '/token']) {
    assert.equal((await app.request('/api/admin/auth' + path, { method: 'POST', headers, body: '{}' })).status, 404);
  }
});
test('failed password changes never clear the initial-change requirement', async () => {
  const f = fixture('administrator', true); f.rejectPassword();
  assert.equal((await f.app.request('/api/admin/auth/change-password', { method: 'POST', headers, body: JSON.stringify({ currentPassword: 'temporary-password', newPassword: 'A distinct permanent password.' }) })).status, 400);
  assert.ok(!f.changes.some(sql => sql.startsWith('UPDATE')));
});
test('successful password changes clear the requirement only in the independent admin table', async () => {
  const f = fixture('administrator', true);
  assert.equal((await f.app.request('/api/admin/auth/change-password', { method: 'POST', headers, body: JSON.stringify({ currentPassword: 'temporary-password', newPassword: 'A distinct permanent password.' }) })).status, 200);
  assert.ok(f.changes.some(sql => sql.startsWith('UPDATE koinonia_admin_auth_users')));
  assert.ok(!f.changes.some(sql => sql.includes('neon_auth')));
  assert.equal((await f.app.request('/api/admin/users', { headers })).status, 200);
});
test('a manager can create limited accounts but cannot create a second owner', async () => {
  const { app, changes } = fixture();
  const create = (role: string, communityIds?: string[]) => app.request('/api/admin/users', { method: 'POST', headers, body: JSON.stringify({ name: 'Compte test', email: 'team@example.invalid', role, communityIds }) });
  assert.equal((await create('owner')).status, 400);
  assert.equal((await create('breakfast_editor', ['group-1'])).status, 400);
  for (const role of assignableAdminRoles) {
    const response = await create(role, role === 'community_animator' ? ['group-1'] : undefined);
    assert.equal(response.status, 201);
    const result = await response.json();
    assert.equal(result.role, role);
    assert.equal(result.mustChangePassword, true);
    assert.ok(result.temporaryPassword.length >= 24);
  }
  assert.equal(changes.filter(sql => sql.startsWith('INSERT INTO koinonia_community_admins')).length, 1);
});

test('community roles cannot access team accounts, Breakfasts or the platform member directory', async () => {
  for (const role of ['community_admin', 'community_animator']) {
    const { app } = fixture(role);
    for (const path of ['/users', '/breakfasts', '/members']) {
      assert.equal((await app.request('/api/admin' + path, { headers })).status, 403);
    }
  }
});
