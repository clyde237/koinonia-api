import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { communityNotificationRoutes } from '../src/breakfast-notification-routes.js';
import {
  COMMUNITY_NOTIFICATION_CHANNEL_ID,
  COMMUNITY_NOTIFICATION_SOUND,
  formatCommunityPushBody,
  sendCommunityNotifications,
} from '../src/community-notifications.js';
import type { Database } from '../src/db.js';

test('community notification preference route scopes updates to authenticated user', async () => {
  const queries: { sql: string; parameters: unknown[] }[] = [];
  const pool = asDatabase(async (sql, parameters = []) => {
    queries.push({ sql, parameters });
    return { rows: [], rowCount: 1 };
  });
  const app = new Hono<{ Variables: { userId: string } }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'member-1');
    await next();
  });
  app.route('/', communityNotificationRoutes(pool));

  const badRes = await app.request('/preference', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: 'yes' }),
  });
  assert.equal(badRes.status, 400);

  const okRes = await app.request('/preference', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { enabled: false });
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /communityNotifications/);
  assert.deepEqual(queries[0].parameters, ['member-1', false]);
});

test('sendCommunityNotifications dispatches native Android default sound notifications and verifies receipts', async t => {
  const token = 'ExpoPushToken[GroupDevice_1]';
  const states: unknown[] = [];
  let sendPending = true;
  let receiptDue = false;
  const delivery = {
    message_id: 'msg-1',
    community_id: 'priere',
    token,
    community_name: 'Intercession',
    sender_name: 'Élise',
    body: 'Message vocal',
    has_audio: true,
    expires_at: 2000000000,
  };

  const pool = asDatabase(async (sql, parameters = []) => {
    if (sql.startsWith('WITH due')) {
      if (parameters[0] === 'pending' && sendPending) {
        sendPending = false;
        return { rows: [delivery] };
      }
      return { rows: parameters[0] === 'submitted' && receiptDue ? [{ ...delivery, ticket_id: 'ticket-grp-1' }] : [] };
    }
    if (sql.includes('jsonb_to_recordset')) states.push(JSON.parse(String(parameters[0]))[0].state);
    if (sql.startsWith('DELETE FROM')) states.push(parameters[0]);
    return { rows: [] };
  });

  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(String(options?.body));
    if (String(url).endsWith('/send')) {
      assert.deepEqual(body, [{
        to: token,
        title: 'Intercession',
        body: 'Élise a envoyé un message vocal',
        data: { type: 'community-message', communityId: 'priere', messageId: 'msg-1' },
        channelId: COMMUNITY_NOTIFICATION_CHANNEL_ID,
        sound: COMMUNITY_NOTIFICATION_SOUND,
        priority: 'high',
        expiration: 2000000000,
      }]);
      assert.equal(COMMUNITY_NOTIFICATION_CHANNEL_ID, 'community-messages-v1');
      assert.equal(COMMUNITY_NOTIFICATION_SOUND, 'default');
      return Response.json({ data: [{ status: 'ok', id: 'ticket-grp-1' }] });
    }
    assert.deepEqual(body, { ids: ['ticket-grp-1'] });
    return Response.json({ data: { 'ticket-grp-1': { status: 'error', details: { error: 'DeviceNotRegistered' } } } });
  });

  await sendCommunityNotifications(pool, 'expo-token');
  assert.deepEqual(states, ['submitted']);
  receiptDue = true;
  await sendCommunityNotifications(pool, 'expo-token');
  assert.deepEqual(states, ['submitted', 'done', [token]]);
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('formatCommunityPushBody formats text, voice, and truncates safely', () => {
  assert.equal(formatCommunityPushBody('Marc', 'Message vocal', true), 'Marc a envoyé un message vocal');
  assert.equal(formatCommunityPushBody('Marc', 'Amen !', false), 'Marc : Amen !');
  const long = formatCommunityPushBody('Marc', 'A'.repeat(200), false);
  assert.equal(long.length, 140);
  assert.ok(long.endsWith('…'));
});

test('migration 016 wraps DDL and trigger function in a single DO block for Neon HTTP', async () => {
  const sql = await readFile(new URL('../migrations/016_community_notifications.sql', import.meta.url), 'utf8');
  assert.match(sql, /^\s*DO\s+\$\$/i);
  assert.match(sql, /END\s+\$\$;\s*$/i);
  assert.match(sql, /koinonia_community_push_on_message/);
});

function asDatabase(query: (sql: string, parameters?: unknown[]) => Promise<object>): Database {
  return { query } as unknown as Database;
}
