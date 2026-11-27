import { getDailyVerse, type DailyVerseRecord } from './bible.js';
import type { Database } from './db.js';
import { findNextScheduledPublishAt, promoteDueScheduledBreakfasts } from './breakfasts-repository.js';
import { wakeBreakfastNotifications } from './breakfast-notifications.js';

export interface CronDailyVerseOptions {
  date?: string;
  daysAhead?: number;
  force?: boolean;
}

export interface CronDailyVerseResult {
  generated: DailyVerseRecord[];
  summary: string;
}

function formatDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Exécute la génération / vérification du verset du jour.
 * Idéal pour être appelé en tâche planifiée (cron-job), CLI ou tâche d'arrière-plan.
 */
export function runDailyVerseCron(options: CronDailyVerseOptions = {}): CronDailyVerseResult {
  const generated: DailyVerseRecord[] = [];
  const daysAhead = Math.max(options.daysAhead ?? 1, 0);

  if (options.date) {
    const record = getDailyVerse(options.date, options.force ?? false);
    generated.push(record);
  } else {
    const today = new Date();
    for (let offset = 0; offset <= daysAhead; offset++) {
      const targetDate = new Date(today);
      targetDate.setDate(today.getDate() + offset);
      const dateStr = formatDate(targetDate);
      const record = getDailyVerse(dateStr, options.force ?? false);
      generated.push(record);
    }
  }

  const summary = generated
    .map(r => `[${r.date}] ${r.bookName} ${r.chapter}:${r.number} - « ${r.text.slice(0, 40)}... »`)
    .join('\n');

  return {
    generated,
    summary,
  };
}

/**
 * Planificateur automatique intégré au serveur Hono.
 * S'exécute au démarrage puis chaque nuit à 00:00:05 pour garantir que le verset
 * du jour suivant est pré-généré et disponible sans délai.
 */
export function startDailyVerseScheduler(): { stop: () => void } {
  let timer: NodeJS.Timeout | null = null;
  let active = true;

  const scheduleNext = () => {
    if (!active) return;
    try {
      runDailyVerseCron({ daysAhead: 1 });
    } catch (err) {
      console.error('[CRON-DAILY-VERSE] Erreur lors de la génération automatique :', err);
    }

    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
    const msUntilMidnight = Math.max(nextMidnight.getTime() - now.getTime(), 1000);

    timer = setTimeout(() => {
      scheduleNext();
    }, msUntilMidnight);
  };

  // Exécution initiale
  scheduleNext();

  return {
    stop: () => {
      active = false;
      if (timer) clearTimeout(timer);
    },
  };
}

// Plafond inférieur au max 32 bits (~24,8 jours) de setTimeout pour supporter les programmations à 1 mois+.
const MAX_TIMER_MS = 6 * 60 * 60 * 1000;
const scheduleListeners = new Set<() => void>();

export function notifyBreakfastScheduleChanged(): void {
  for (const listener of scheduleListeners) listener();
  wakeBreakfastNotifications();
}

/**
 * Publie automatiquement les Breakfasts programmés dès que la date et l'heure
 * (fuseau Africa/Douala, UTC+1) sont atteintes, même pour des échéances à 1 mois ou plus.
 */
export function startBreakfastPublishScheduler(pool: Database): { stop: () => void; refresh: () => void } {
  let timer: NodeJS.Timeout | null = null;
  let active = true;
  let running = false;
  let dirty = false;

  const arm = async () => {
    if (!active || running) {
      if (running) dirty = true;
      return;
    }
    running = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      const promoted = await promoteDueScheduledBreakfasts(pool);
      for (const row of promoted) {
        console.log(`[CRON-BREAKFAST] Publication automatique : ${row.id} (${row.title})`);
      }
      const nextIso = await findNextScheduledPublishAt(pool);
      if (active) {
        const delay = nextIso
          ? Math.min(Math.max(Date.parse(nextIso) - Date.now() + 250, 1000), MAX_TIMER_MS)
          : MAX_TIMER_MS;
        timer = setTimeout(() => { void arm(); }, delay);
      }
    } catch (err) {
      console.error('[CRON-BREAKFAST] Erreur lors de la publication programmée :', err);
      if (active) timer = setTimeout(() => { void arm(); }, 60_000);
    } finally {
      running = false;
      if (dirty && active) {
        dirty = false;
        void arm();
      }
    }
  };

  const refresh = () => { void arm(); };
  scheduleListeners.add(refresh);
  void arm();

  return {
    refresh,
    stop: () => {
      active = false;
      scheduleListeners.delete(refresh);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
