import type { Database } from './db.js';

const batchSize = 100;
const notificationLifetimeSeconds = 15 * 60;
const listeners = new Set<() => void>();

type Delivery = {
  breakfast_id: string;
  token: string;
  title: string;
  expires_at: number;
  ticket_id?: string;
};

type Ticket = { status?: string; id?: string; message?: string; details?: { error?: string } };
type Outcome = { breakfast_id: string; token: string; state: 'pending' | 'submitted' | 'done'; ticket_id?: string; last_error?: string | null };

export function wakeBreakfastNotifications() {
  for (const listener of listeners) listener();
}

async function claim(pool: Database, state: 'pending' | 'submitted'): Promise<Delivery[]> {
  const result = await pool.query(
    `WITH due AS (
       SELECT q.breakfast_id, q.token, b.title FROM koinonia_breakfast_push_deliveries q
       JOIN koinonia_breakfasts b ON b.id = q.breakfast_id
       LEFT JOIN koinonia_breakfast_push_subscribers s ON s.token = q.token AND s.user_id = q.user_id
       WHERE q.state = $1 AND q.next_attempt_at <= now()
         AND (($1 = 'pending' AND s.token IS NOT NULL AND b.status = 'published'
             AND q.attempts < 5 AND q.queued_at > now() - interval '15 minutes')
           OR ($1 = 'submitted' AND q.queued_at > now() - interval '1 day'))
       ORDER BY q.next_attempt_at
       LIMIT $2 FOR UPDATE OF q SKIP LOCKED
     )
     UPDATE koinonia_breakfast_push_deliveries q
     SET next_attempt_at = now() + interval '1 minute',
         attempts = q.attempts + CASE WHEN $1 = 'pending' THEN 1 ELSE 0 END
     FROM due WHERE q.breakfast_id = due.breakfast_id AND q.token = due.token
     RETURNING q.breakfast_id, q.token, q.ticket_id, due.title, floor(extract(epoch FROM q.queued_at))::int + $3::int AS expires_at`,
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
      `UPDATE koinonia_breakfast_push_deliveries q
       SET state = x.state,
           ticket_id = COALESCE(x.ticket_id, q.ticket_id),
           last_error = COALESCE(x.last_error, q.last_error),
           next_attempt_at = now() + CASE WHEN x.state = 'submitted' THEN interval '15 minutes' ELSE interval '1 minute' END
       FROM jsonb_to_recordset($1::jsonb) AS x(breakfast_id text, token text, state text, ticket_id text, last_error text)
       WHERE q.breakfast_id = x.breakfast_id AND q.token = x.token`,
      [JSON.stringify(outcomes)],
    );
  }
  if (invalid.size) await pool.query('DELETE FROM koinonia_breakfast_push_devices WHERE token = ANY($1::text[])', [[...invalid]]);
}

export async function sendBreakfastNotifications(pool: Database, accessToken?: string) {
  const pending = await claim(pool, 'pending');
  if (pending.length) {
    const tickets = await expoRequest<Ticket[]>('send', pending.map(row => ({
      to: row.token,
      title: 'Un nouveau Breakfast est disponible',
      body: row.title,
      data: { type: 'breakfast-published', breakfastId: row.breakfast_id },
      channelId: 'breakfast-publications-v2',
      sound: 'breakfast_generique.wav',
      priority: 'high',
      expiration: row.expires_at,
    })), accessToken);
    if (!Array.isArray(tickets) || tickets.length !== pending.length) throw new Error('Réponse de notification incomplète.');

    const invalid = new Set<string>();
    const outcomes = pending.map(({ breakfast_id, token }, index): Outcome => {
      const ticket = tickets[index];
      if (ticket.status === 'ok' && ticket.id) return { breakfast_id, token, state: 'submitted', ticket_id: ticket.id, last_error: null };
      const code = ticket.details?.error;
      const errDetail = code ? `${code}${ticket.message ? `: ${ticket.message}` : ''}` : (ticket.message ?? 'unknown_ticket_error');
      if (code === 'DeviceNotRegistered') invalid.add(token);
      if (code === 'InvalidCredentials') console.error('[BREAKFAST-PUSH] Configuration des identifiants Expo/FCM requise.');
      else console.warn(`[BREAKFAST-PUSH] Refus ticket Expo (${errDetail})`);
      return { breakfast_id, token, state: code === 'MessageRateExceeded' ? 'pending' : 'done', last_error: errDetail };
    });
    await saveOutcomes(pool, outcomes, invalid);
  }

  const submitted = await claim(pool, 'submitted');
  if (submitted.length) {
    const receipts = await expoRequest<Record<string, Ticket>>('getReceipts', { ids: submitted.map(row => row.ticket_id) }, accessToken);
    const invalid = new Set<string>();
    const outcomes = submitted.flatMap(({ breakfast_id, token, ticket_id }): Outcome[] => {
      const receipt = ticket_id && receipts?.[ticket_id];
      if (!receipt) return [];
      const errCode = receipt.details?.error;
      if (errCode === 'DeviceNotRegistered') invalid.add(token);
      if (receipt.status === 'error') {
        const errDetail = errCode ? `${errCode}${receipt.message ? `: ${receipt.message}` : ''}` : (receipt.message ?? 'receipt_error');
        console.warn(`[BREAKFAST-PUSH] Échec livraison Expo (${errDetail})`);
        return [{ breakfast_id, token, state: 'done', last_error: errDetail }];
      }
      return [{ breakfast_id, token, state: 'done' }];
    });
    await saveOutcomes(pool, outcomes, invalid);
  }
  return pending.length === batchSize || submitted.length === batchSize;
}

export function startBreakfastNotificationWorker(pool: Database, accessToken?: string) {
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
      if (await sendBreakfastNotifications(pool, accessToken)) wakeRequested = true;
    } catch (error) {
      delay = 15 * 60_000;
      // Les requêtes restent éligibles à une nouvelle tentative après le délai de réservation.
      const code = (error as { code?: string }).code;
      if (code !== '42P01') console.error('[BREAKFAST-PUSH]', code ?? 'Synchronisation des notifications interrompue.');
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
