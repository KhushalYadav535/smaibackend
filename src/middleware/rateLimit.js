import { AppError } from '../utils/errors.js';

const buckets = new Map();

/**
 * Sliding-window in-memory rate limiter for API and auth abuse controls (v2.0 Section 24).
 */
export function createRateLimiter({ windowMs = 60_000, max = 120, keyPrefix = 'api' } = {}) {
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const identity = req.auth?.userId || ip;
    const key = `${keyPrefix}:${identity}`;
    const now = Date.now();

    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - entry.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > max) {
      throw new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests. Please wait before retrying.', [
        { retryAfterSeconds: Math.ceil((entry.resetAt - now) / 1000) },
      ]);
    }

    // Periodic cleanup to keep memory bounded
    if (buckets.size > 5000) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }

    next();
  };
}
