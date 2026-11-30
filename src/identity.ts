import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Config } from './config.js';
import { networkFailureCode, ServiceUnavailableError } from './service-errors.js';

export function createIdentityVerifier(config: Config, keys?: JWTVerifyGetKey) {
  const jwks = keys ?? createRemoteJWKSet(new URL(config.NEON_AUTH_JWKS_URL), { timeoutDuration: 10000, cooldownDuration: 30000, cacheMaxAge: 600000 });
  const origin = new URL(config.NEON_AUTH_URL).origin;
  return async (token: string) => {
    let verified;
    try { verified = await jwtVerify(token, jwks, { algorithms: ['EdDSA'], issuer: origin, audience: origin, requiredClaims: ['sub', 'exp', 'iat'], clockTolerance: 5 });
    } catch (error) {
      if (networkFailureCode(error) || (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_JWKS_TIMEOUT')) {
        throw new ServiceUnavailableError('AUTH_UNAVAILABLE', error);
      }
      throw error;
    }
    const { payload } = verified;
    if (!payload.sub || payload.banned === true) throw new Error('Identité non autorisée.');
    return payload.sub;
  };
}
