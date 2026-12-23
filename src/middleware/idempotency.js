import jwt from 'jsonwebtoken';
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';

const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const SKIP_PATHS = [
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/webhooks/meta',
  '/api/v1/internal/scheduler/tick',
];

function extractTenantIdFromAuthHeader(req) {
  if (req.auth?.tenantId) return req.auth.tenantId;
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(auth.slice(7).trim(), env.jwtSecret);
    return decoded?.tenantId || null;
  } catch {
    return null;
  }
}

/**
 * DB-backed Idempotency-Key middleware for all JSON mutating endpoints (§1 Phase 0).
 * Replays stored responses for identical (tenantId, key, method, path) within TTL.
 */
export function idempotencyMiddleware(req, res, next) {
  if (!MUTATING_METHODS.has(req.method)) return next();
  const rawKey = String(req.headers['idempotency-key'] || '').trim();
  if (!rawKey || rawKey.length > 160) return next();

  const fullPath = String(req.originalUrl || req.url || '').split('?')[0];
  if (SKIP_PATHS.some((p) => fullPath.startsWith(p))) return next();

  const tenantId = extractTenantIdFromAuthHeader(req);
  const scopedKey = `${tenantId || 'anon'}:${req.method}:${fullPath}:${rawKey}`;

  prisma.idempotencyRecord
    .findUnique({ where: { key: scopedKey } })
    .then((existing) => {
      if (existing && existing.expiresAt > new Date()) {
        res.setHeader('X-Idempotent-Replay', 'true');
        const replayBody =
          existing.responseBody && typeof existing.responseBody === 'object' && !Array.isArray(existing.responseBody)
            ? { ...existing.responseBody, idempotentReplay: true }
            : existing.responseBody;
        return res.status(existing.statusCode).json(replayBody);
      }

      const originalJson = res.json.bind(res);
      res.json = (body) => {
        const statusCode = res.statusCode || 200;
        if (statusCode >= 200 && statusCode < 300) {
          prisma.idempotencyRecord
            .upsert({
              where: { key: scopedKey },
              update: {
                statusCode,
                responseBody: body && typeof body === 'object' ? body : { value: body },
                expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
              },
              create: {
                tenantId,
                key: scopedKey,
                method: req.method,
                path: fullPath,
                statusCode,
                responseBody: body && typeof body === 'object' ? body : { value: body },
                expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
              },
            })
            .catch(() => {})
            .finally(() => {
              originalJson(body);
            });
          return res;
        }
        return originalJson(body);
      };
      return next();
    })
    .catch(() => next());
}
