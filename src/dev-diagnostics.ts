import { networkFailureCode, ServiceUnavailableError } from './service-errors.js';

// Les rapports de développement gardent les emplacements dans le code,
// mais jamais les messages bruts du pilote, les requêtes ou les identifiants.
export function safeDiagnosticError(value: unknown, depth = 0): Error {
  const original = value instanceof Error ? value : new Error('UnknownError');
  const record = original as Error & { code?: unknown; sourceError?: unknown };
  const name = /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(original.name) ? original.name : 'Error';
  const code = networkFailureCode(value)
    ?? (typeof record.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(record.code) ? record.code : 'INTERNAL_ERROR');
  const message = value instanceof ServiceUnavailableError ? value.message : `${name} (${code})`;
  const nested = original.cause ?? record.sourceError;
  const safe = new Error(message, nested && depth < 5 ? { cause: safeDiagnosticError(nested, depth + 1) } : undefined);
  safe.name = name;
  const frames = original.stack?.split('\n').filter(line => /^\s+at /.test(line))
    .map(line => line.replace(/https?:\/\/\S+/g, '[service]')) ?? [];
  safe.stack = `${name}: ${message}\n${frames.join('\n')}`;
  return safe;
}

export async function reportDevelopmentError(error: unknown) {
  try {
    const { createReport, renderAnsi } = await import('my-bad');
    const cwd = process.cwd();
    const report = await createReport(safeDiagnosticError(error), { cwd });
    console.error(renderAnsi(report, { cwd }));
  } catch {
    // Le diagnostic ne doit jamais remplacer la réponse d'erreur de l'API.
    console.error('Le rapport de développement détaillé est indisponible.');
  }
}
