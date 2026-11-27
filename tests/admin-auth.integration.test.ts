import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readConfig } from '../src/config.js';
import { createDatabase } from '../src/db.js';
import { createAdminAuth } from '../src/admin-auth.js';
import { createApp } from '../src/app.js';
import { createIdentityVerifier } from '../src/identity.js';

test('independent admin: login, initial password, roles, logout and unchanged mobile credentials', {
  skip: process.env.RUN_DATABASE_TESTS !== '1', timeout: 300000,
}, async () => {
  const config = readConfig();
  const pool = createDatabase(config);
  const auth = createAdminAuth(config);
  const app = createApp({ config, pool, adminAuth: auth, verifyIdentity: createIdentityVerifier(config) });
  const mobile = JSON.parse(await readFile(join(config.DATA_DIR, 'integration-user.json'), 'utf8'));
  assert.ok(mobile.email.endsWith('@example.invalid'));
  const jar = new Map<string, string>();
  const ids: string[] = [];
  const request = async (path: string, body?: unknown, cookies = true) => {
    const result = await app.request('/api/admin' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Origin: 'http://localhost:5173', 'Content-Type': 'application/json',
        Cookie: cookies ? [...jar].map(([key, value]) => `${key}=${value}`).join('; ') : '' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const cookie of result.headers.getSetCookie()) {
      const pair = cookie.split(';')[0]; const split = pair.indexOf('=');
      if (pair.slice(split + 1)) jar.set(pair.slice(0, split), pair.slice(split + 1)); else jar.delete(pair.slice(0, split));
    }
    return { status: result.status, data: await result.json(), headers: result.headers };
  };
  const nativeMobileLogin = async () => {
    const response = await fetch(config.NEON_AUTH_URL + '/sign-in/email', {
      method: 'POST', headers: { Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: mobile.email, password: mobile.password }), signal: AbortSignal.timeout(30000),
    });
    const status = response.status;
    const cookie = response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    if (status === 200) {
      const tokenResponse = await fetch(config.NEON_AUTH_URL + '/token', { headers: { Cookie: cookie, Origin: 'http://localhost:3000' }, signal: AbortSignal.timeout(30000) });
      assert.equal(tokenResponse.status, 200);
      const token = await tokenResponse.json() as { token: string };
      const profile = await app.request('/api/me/profile', { headers: { Authorization: `Bearer ${token.token}` } });
      assert.equal(profile.status, 200);
    }
    // Fermer uniquement la session synthétique créée par ce contrôle.
    if (cookie) await fetch(config.NEON_AUTH_URL + '/sign-out', { method: 'POST', headers: {
      Origin: 'http://localhost:3000', 'Content-Type': 'application/json', Cookie: cookie,
    }, body: '{}', signal: AbortSignal.timeout(30000) });
    return status;
  };
  try {
    assert.equal(await nativeMobileLogin(), 200);
    console.info('Parcours réel : identifiants mobiles acceptés.');
    const temporary = randomUUID() + '-Temporary!';
    const created = await auth.api.createUser({ body: { email: mobile.email, name: 'Test indépendant', password: temporary, role: 'administrator' } });
    ids.push(created.user.id);
    assert.notEqual(created.user.id, mobile.userId);
    assert.equal((await request('/auth/sign-in/email', { email: mobile.email, password: mobile.password })).status, 401);
    const login = await request('/auth/sign-in/email', { email: mobile.email, password: temporary });
    assert.equal(login.status, 200);
    console.info('Parcours réel : connexion administrative établie.');
    assert.ok(login.headers.getSetCookie().some(value => value.includes('koinonia-admin-v2.') && value.includes('Path=/api/admin') && value.toLowerCase().includes('httponly')));
    assert.equal((await request('/auth/get-session')).data.user.id, created.user.id);
    assert.equal((await request('/me')).data.mustChangePassword, true);
    assert.equal((await request('/users')).status, 403);
    const changed = await request('/auth/change-password', { currentPassword: temporary, newPassword: randomUUID() + '-Permanent!' });
    assert.equal(changed.status, 200);
    console.info('Parcours réel : mot de passe admin remplacé.');
    assert.equal((await request('/me')).data.mustChangePassword, false);
    assert.equal((await request('/users')).status, 200);
    const editor = await request('/users', { email: `editor-${randomUUID()}@example.invalid`, name: 'Éditeur indépendant', role: 'breakfast_editor' });
    assert.equal(editor.status, 201); ids.push(editor.data.id);
    assert.equal((await request('/auth/sign-out', {})).status, 200);
    assert.equal((await request('/me')).status, 401);
    assert.equal((await request('/auth/get-session')).data, null);
    assert.equal(await nativeMobileLogin(), 200);
  } finally {
    if (ids.length) await pool.query('DELETE FROM koinonia_admin_auth_users WHERE id = ANY($1::text[]) AND email LIKE $2', [ids, '%@example.invalid']);
  }
});
