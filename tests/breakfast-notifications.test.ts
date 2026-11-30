import assert from 'node:assert/strict';
import test from 'node:test';
import { Hono } from 'hono';
import { breakfastNotificationRoutes } from '../src/breakfast-notification-routes.js';
import { sendBreakfastNotifications } from '../src/breakfast-notifications.js';
import type { Database } from '../src/db.js';

test('a mobile notification registration and preference are scoped to the authenticated account', async t => {
  const queries: unknown[][] = [];
  const pool = asDatabase(async (_sql, parameters = []) => {
    queries.push(parameters);
    return { rows: [], rowCount: 1 };
  });
  const app = new Hono<{ Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'account-1');
    await next();
  });
  app.route('/', breakfastNotificationRoutes(pool));
  const request = (path: string, method: string, body: object) => app.request(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const token = 'ExpoPushToken[Device_123]';

  assert.equal((await request('/device', 'PUT', { token, userId: 'account-2' })).status, 400);
  assert.equal((await request('/device', 'PUT', { token })).status, 200);
  assert.equal((await request('/preference', 'PATCH', { enabled: false })).status, 200);
  assert.equal((await request('/device', 'DELETE', { token })).status, 200);
  assert.deepEqual(queries, [[token, 'account-1'], ['account-1', false], ['account-1', token]]);
});

test('delivery sends the bundled sound and keeps Expo tickets for receipt verification', async t => {
  const token = 'ExpoPushToken[Device_123]';
  const states: unknown[] = [];
  let send = true;
  let receiptDue = false;
  const delivery = { breakfast_id: 'morning', title: 'Paix', token, expires_at: 2000000000 };
  const pool = asDatabase(async (sql, parameters = []) => {
    if (sql.startsWith('WITH due')) {
      if (parameters[0] === 'pending' && send) {
        send = false;
        return { rows: [delivery] };
      }
      return { rows: parameters[0] === 'submitted' && receiptDue ? [{ ...delivery, ticket_id: 'receipt-1' }] : [] };
    }
    if (sql.includes('jsonb_to_recordset')) states.push(JSON.parse(String(parameters[0]))[0].state);
    if (sql.startsWith('DELETE FROM')) states.push(parameters[0]);
    return { rows: [] };
  });
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith('/send')) {
      assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer test');
      assert.deepEqual(body, [{
        to: token, title: 'Un nouveau Breakfast est disponible', body: 'Paix',
        data: { type: 'breakfast-published', breakfastId: 'morning' },
        channelId: 'breakfast-publications-v1', sound: 'breakfast_generique.wav',
        priority: 'high', expiration: 2000000000,
      }]);
      return Response.json({ data: [{ status: 'ok', id: 'receipt-1' }] });
    }
    assert.deepEqual(body, { ids: ['receipt-1'] });
    return Response.json({ data: { 'receipt-1': { status: 'error', details: { error: 'DeviceNotRegistered' } } } });
  });

  await sendBreakfastNotifications(pool, 'test');
  assert.deepEqual(states, ['submitted']);
  assert.equal(fetch.mock.callCount(), 1);
  receiptDue = true;
  await sendBreakfastNotifications(pool, 'test');
  assert.deepEqual(states, ['submitted', 'done', [token]]);
  assert.equal(fetch.mock.callCount(), 2);
});

function asDatabase(query: (sql: string, parameters?: unknown[]) => Promise<object>): Database {
  return { query } as unknown as Database;
}
