type Failure = { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; sourceError?: unknown; errors?: unknown };
const networkCodes = new Set([
  'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNRESET', 'ECONNREFUSED',
  'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

// Neon conserve l'erreur fetch dans sourceError, et non dans cause.
// Extraire seulement des codes connus : jamais de SQL, d'URL ni d'identifiants.
export function networkFailureCode(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== 'object' || depth > 5) return undefined;
  const failure = error as Failure;
  if (typeof failure.code === 'string' && networkCodes.has(failure.code)) return failure.code;
  if (failure.name === 'TimeoutError') return 'ETIMEDOUT';
  if (failure.name === 'AbortError') return 'REQUEST_ABORTED';
  if (
    failure.name === 'NeonDbError' &&
    typeof failure.message === 'string' &&
    /HTTP status 402|exceeded the quota/i.test(failure.message)
  ) {
    return 'NEON_QUOTA_EXCEEDED';
  }
  for (const nested of [failure.sourceError, failure.cause, ...(Array.isArray(failure.errors) ? failure.errors : [])]) {
    const code = networkFailureCode(nested, depth + 1);
    if (code) return code;
  }
  return undefined;
}

export class ServiceUnavailableError extends Error {
  constructor(public readonly code: 'DATABASE_UNAVAILABLE' | 'AUTH_UNAVAILABLE', cause: unknown) {
    super(code === 'DATABASE_UNAVAILABLE'
      ? 'La base de données est temporairement inaccessible. Réessayez dans quelques secondes.'
      : 'Le service de connexion est temporairement inaccessible. Réessayez dans quelques secondes.', { cause });
    this.name = 'ServiceUnavailableError';
  }
}
