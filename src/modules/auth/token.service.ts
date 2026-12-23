import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../config/index.js';
import type { AccessTokenClaims } from '../../types/auth.js';
import { generateToken, hashToken } from '../../utils/crypto.js';
import { durationToSeconds } from '../../utils/duration.js';

export const ACCESS_TOKEN_TTL_SECONDS = durationToSeconds(config.auth.accessTtl);

export function signAccessToken(claims: AccessTokenClaims): string {
  return jwt.sign({ sid: claims.sid, org: claims.org }, config.auth.jwtSecret, {
    algorithm: 'HS256',
    subject: claims.sub,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    issuer: config.auth.issuer,
    audience: config.auth.audience,
    jwtid: crypto.randomUUID(),
  });
}

/** Returns claims or null. Algorithm is pinned (no "none"/RS confusion), issuer & audience checked. */
export function verifyAccessToken(token: string): AccessTokenClaims | null {
  try {
    const payload = jwt.verify(token, config.auth.jwtSecret, {
      algorithms: ['HS256'],
      issuer: config.auth.issuer,
      audience: config.auth.audience,
    });
    if (typeof payload !== 'object' || typeof payload.sub !== 'string') return null;
    const { sid, org } = payload as Record<string, unknown>;
    if (typeof sid !== 'string' || (typeof org !== 'string' && org !== null)) return null;
    return { sub: payload.sub, sid, org, ...(typeof payload.exp === 'number' ? { exp: payload.exp } : {}) };
  } catch {
    return null;
  }
}

/** Opaque refresh token: the raw value goes to the client cookie, only its HMAC is stored. */
export function newRefreshToken(): { raw: string; hash: string } {
  const raw = generateToken(48);
  return { raw, hash: hashToken(raw) };
}

export function newOneTimeToken(): { raw: string; hash: string } {
  const raw = generateToken(32);
  return { raw, hash: hashToken(raw) };
}
