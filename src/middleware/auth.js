import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/db.js';
import { ForbiddenError, UnauthorizedError } from '../utils/errors.js';

export function signAuthToken(payload) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: env.jwtExpiresIn });
}

const AUTH_CACHE_TTL_MS = 1500;
const authContextCache = new Map();

export function invalidateAuthCache({ tenantId = null, userId = null } = {}) {
  if (!tenantId && !userId) {
    authContextCache.clear();
    return;
  }
  for (const [key, entry] of authContextCache.entries()) {
    const matchTenant = !tenantId || entry.tenantId === tenantId;
    const matchUser = !userId || entry.userId === userId;
    if (matchTenant && matchUser) {
      authContextCache.delete(key);
    }
  }
}

export async function authenticate(req, _res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing or invalid Authorization header.');
  }

  const token = header.slice(7).trim();
  let decoded;
  try {
    decoded = jwt.verify(token, env.jwtSecret);
  } catch {
    throw new UnauthorizedError('Invalid or expired session token.');
  }

  const useCache = process.env.NODE_ENV !== 'test';
  const cacheKey = `${decoded.userId}::${decoded.tenantId}`;
  if (useCache) {
    const cached = authContextCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      req.auth = cached.auth;
      return next();
    }
  }

  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    select: {
      id: true,
      email: true,
      name: true,
      isActive: true,
      memberships: {
        where: { tenantId: decoded.tenantId },
        select: {
          tenantId: true,
          role: true,
          tenant: { select: { name: true } },
        },
      },
    },
  });

  if (!user || !user.isActive || user.memberships.length === 0) {
    throw new UnauthorizedError('User session or tenant membership is no longer valid.');
  }

  const membership = user.memberships[0];
  const authObj = {
    userId: user.id,
    email: user.email,
    name: user.name,
    tenantId: membership.tenantId,
    tenantName: membership.tenant.name,
    role: membership.role,
  };
  if (useCache) {
    authContextCache.set(cacheKey, {
      auth: authObj,
      tenantId: membership.tenantId,
      userId: user.id,
      expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
    });
  }
  req.auth = authObj;

  next();
}

export function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.auth) {
      throw new UnauthorizedError();
    }
    if (!allowedRoles.includes(req.auth.role)) {
      throw new ForbiddenError(`Role ${req.auth.role} cannot perform this action. Required: ${allowedRoles.join(', ')}`);
    }
    next();
  };
}
