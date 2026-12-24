import type { Database } from './db.js';

export const COMMUNITY_NOTIFICATION_CHANNEL_ID = 'community-messages-v1';
export const COMMUNITY_NOTIFICATION_SOUND = 'default';

const batchSize = 100;
const notificationLifetimeSeconds = 15 * 60;
const listeners = new Set<() => void>();

type Delivery = {
  message_id: string;
  community_id: string;
  token: string;
  community_name: string;
  sender_name: string;
  body: string;
  has_audio: boolean;
  expires_at: number;
  ticket_id?: string;
};

type Ticket = { status?: string; id?: string; message?: string; details?: { error?: string } };
type Outcome = { message_id: string; token: string; state: 'pending' | 'submitted' | 'done'; ticket_id?: string; last_error?: string | null };

export function wakeCommunityNotifications() {
  for (const listener of listeners) listener();
}

export function formatCommunityPushBody(senderName: string, body: string, hasAudio: boolean): string {
  const cleanSender = senderName.trim() || 'Membre Koinonia';
  const cleanBody = body.trim();
  if (hasAudio && (!cleanBody || cleanBody === 'Message vocal')) {
    return `${cleanSender} a envoyé un message vocal`;
  }
  const combined = cleanBody ? `${cleanSender} : ${cleanBody}` : cleanSender;
  return combined.length > 140 ? `${combined.slice(0, 139)}…` : combined;
}

async function claim(pool: Database, state: 'pending' | 'submitted'): Promise<Delivery[]> {
  const result = await pool.query(
    `WITH due AS (
       SELECT q.message_id, q.community_id, q.token,
              c.name AS community_name, m.sender_name, m.body,
              (m.audio_key IS NOT NULL) AS has_audio
       FROM koinonia_community_push_deliveries q
       JOIN koinonia_community_messages m ON m.id = q.message_id
       JOIN koinonia_communities c ON c.id = q.community_id
       LEFT JOIN koinonia_community_push_subscribers s
         ON s.token = q.token AND s.user_id = q.user_id AND s.community_id = q.community_id
       WHERE q.state = $1 AND q.next_attempt_at <= now()
         AND (($1 = 'pending' AND s.token IS NOT NULL
             AND (m.sender_user_id IS NULL OR m.sender_user_id <> q.user_id)
             AND q.attempts < 5 AND q.queued_at > now() - interval '15 minutes')
           OR ($1 = 'submitted' AND q.queued_at > now() - interval '1 day'))
       ORDER BY q.next_attempt_at
       LIMIT $2 FOR UPDATE OF q SKIP LOCKED
     )
     UPDATE koinonia_community_push_deliveries q
     SET next_attempt_at = now() + interval '1 minute',
         attempts = q.attempts + CASE WHEN $1 = 'pending' THEN 1 ELSE 0 END
     FROM due WHERE q.message_id = due.message_id AND q.token = due.token
     RETURNING q.message_id, q.community_id, q.token, q.ticket_id,
               due.community_name, due.sender_name, due.body, due.has_audio,
               floor(extract(epoch FROM q.queued_at))::int + $3::int AS expires_at`,
    [state, batchSize, notificationLifetimeSeconds],
  );
  return result.rows as Delivery[];
}

async function expoRequest<T>(path: 'send' | 'getReceipts', body: unknown, accessToken?: string): Promise<T> {
  const response = await fetch('https://exp.host/--/api/v2/push/' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error('Service de notifications indisponible (' + response.status + ').');
  return ((await response.json()) as { data: T }).data;
}

async function saveOutcomes(pool: Database, outcomes: Outcome[], invalid: Set<string>) {
  if (outcomes.length) {
    await pool.query(
      `UPDATE koinonia_community_push_deliveries q
       SET state = x.state,
           ticket_id = COALESCE(x.ticket_id, q.ticket_id),
           last_error = COALESCE(x.last_error, q.last_error),
           next_attempt_at = now() + CASE WHEN x.state = 'submitted' THEN interval '15 minutes' ELSE interval '1 minute' END
       FROM jsonb_to_recordset($1::jsonb) AS x(message_id text, token text, state text, ticket_id text, last_error text)
       WHERE q.message_id = x.message_id AND q.token = x.token`,
      [JSON.stringify(outcomes)],
    );
  }
  if (invalid.size) await pool.query('DELETE FROM koinonia_breakfast_push_devices WHERE token = ANY($1::text[])', [[...invalid]]);
}

export async function sendCommunityNotifications(pool: Database, accessToken?: string) {
  const pending = await claim(pool, 'pending');
  if (pending.length) {
    const tickets = await expoRequest<Ticket[]>('send', pending.map(row => ({
      to: row.token,
      title: row.community_name,
      body: formatCommunityPushBody(row.sender_name, row.body, Boolean(row.has_audio)),
      data: { type: 'community-message', communityId: row.community_id, messageId: row.message_id },
      channelId: COMMUNITY_NOTIFICATION_CHANNEL_ID,
      sound: COMMUNITY_NOTIFICATION_SOUND,
      priority: 'high',
      expiration: row.expires_at,
    })), accessToken);
    if (!Array.isArray(tickets) || tickets.length !== pending.length) throw new Error('Réponse de notification incomplète.');

    const invalid = new Set<string>();
    const outcomes = pending.map(({ message_id, token }, index): Outcome => {
      const ticket = tickets[index];
      if (ticket.status === 'ok' && ticket.id) return { message_id, token, state: 'submitted', ticket_id: ticket.id, last_error: null };
      const code = ticket.details?.error;
      const errDetail = code ? `${code}${ticket.message ? `: ${ticket.message}` : ''}` : (ticket.message ?? 'unknown_ticket_error');
      if (code === 'DeviceNotRegistered') invalid.add(token);
      if (code === 'InvalidCredentials') console.error('[COMMUNITY-PUSH] Configuration des identifiants Expo/FCM requise.');
      else console.warn(`[COMMUNITY-PUSH] Refus ticket Expo (${errDetail})`);
      return { message_id, token, state: code === 'MessageRateExceeded' ? 'pending' : 'done', last_error: errDetail };
    });
    await saveOutcomes(pool, outcomes, invalid);
  }

  const submitted = await claim(pool, 'submitted');
  if (submitted.length) {
    const receipts = await expoRequest<Record<string, Ticket>>('getReceipts', { ids: submitted.map(row => row.ticket_id) }, accessToken);
    const invalid = new Set<string>();
    const outcomes = submitted.flatMap(({ message_id, token, ticket_id }): Outcome[] => {
      const receipt = ticket_id && receipts?.[ticket_id];
      if (!receipt) return [];
      const errCode = receipt.details?.error;
      if (errCode === 'DeviceNotRegistered') invalid.add(token);
      if (receipt.status === 'error') {
        const errDetail = errCode ? `${errCode}${receipt.message ? `: ${receipt.message}` : ''}` : (receipt.message ?? 'receipt_error');
        console.warn(`[COMMUNITY-PUSH] Échec livraison Expo (${errDetail})`);
        return [{ message_id, token, state: 'done', last_error: errDetail }];
      }
      return [{ message_id, token, state: 'done' }];
    });
    await saveOutcomes(pool, outcomes, invalid);
  }
  return pending.length === batchSize || submitted.length === batchSize;
}

export function startCommunityNotificationWorker(pool: Database, accessToken?: string) {
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let wakeRequested = false;
  let stopped = false;

  const run = async () => {
    if (stopped) return;
    if (running) { wakeRequested = true; return; }
    clearTimeout(timer);
    running = true;
    let delay = 6 * 60 * 60_000;
    try {
      if (await sendCommunityNotifications(pool, accessToken)) wakeRequested = true;
    } catch (error) {
      delay = 15 * 60_000;
      const code = (error as { code?: string }).code;
      if (code !== '42P01') console.error('[COMMUNITY-PUSH]', code ?? 'Synchronisation des notifications interrompue.');
    } finally {
      running = false;
      if (!stopped) {
        timer = setTimeout(() => { void run(); }, wakeRequested ? 0 : delay);
        wakeRequested = false;
      }
    }
  };

  const wake = () => { void run(); };
  listeners.add(wake);
  wake();
  return { stop() { stopped = true; clearTimeout(timer); listeners.delete(wake); } };
}
