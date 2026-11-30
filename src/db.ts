import { neon, neonConfig } from '@neondatabase/serverless';
import { getDefaultAutoSelectFamilyAttemptTimeout, setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import type { Config } from './config.js';
import { networkFailureCode, ServiceUnavailableError } from './service-errors.js';

export function configureDatabaseTransport() {
  // Les 250 ms par adresse de Node sont courts sur une liaison à forte latence.
  // Conserver IPv4/IPv6 et TLS ; laisser davantage de temps à chaque tentative.
  setDefaultAutoSelectFamilyAttemptTimeout(Math.max(getDefaultAutoSelectFamilyAttemptTimeout(), 1500));
  // L'adaptateur Better Auth utilise aussi le pilote Neon. Chaque requête reçoit
  // son propre délai, sans réutiliser un signal expiré à l'initialisation.
  neonConfig.fetchFunction ??= (url: Parameters<typeof fetch>[0], options?: Parameters<typeof fetch>[1]) => fetch(url, {
    ...options, signal: options?.signal ?? AbortSignal.timeout(20000),
  });
}

export function createDatabase(config: Config, direct = false) {
  configureDatabaseTransport();
  const sql = neon(direct ? config.DIRECT_DATABASE_URL : config.DATABASE_URL, { fullResults: true, arrayMode: false });
  async function execute<T>(operation: () => Promise<T>, retryRead = false): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await operation(); }
      catch (error) {
        if (!networkFailureCode(error)) throw error;
        // Seules les lectures explicitement désignées peuvent être rejouées.
        // Une écriture ayant peut-être abouti n'est jamais répétée.
        if (retryRead && attempt === 0) continue;
        throw new ServiceUnavailableError('DATABASE_UNAVAILABLE', error);
      }
    }
  }
  return {
    query: (text: string, parameters: unknown[] = [], options: { retryRead?: boolean } = {}) => execute(
      () => sql.query(text, parameters, { fetchOptions: { signal: AbortSignal.timeout(15000) } }), options.retryRead,
    ),
    transaction: (statements: { text: string; parameters?: unknown[] }[]) => execute(
      () => sql.transaction(statements.map(item => sql.query(item.text, item.parameters ?? [])), { fetchOptions: { signal: AbortSignal.timeout(15000) } }),
    ),
  };
}
export type Database = ReturnType<typeof createDatabase>;
