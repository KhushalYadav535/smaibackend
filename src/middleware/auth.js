import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { prisma } from '../config/db.js';
import { ForbiddenError, UnauthorizedError } from '../utils/errors.js';

export function signAuthToken(payload) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: env.jwtExpiresIn });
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

  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    include: {
      memberships: {
        where: { tenantId: decoded.tenantId },
        include: { tenant: true },
      },
    },
  });

  if (!user || !user.isActive || user.memberships.length === 0) {
    throw new UnauthorizedError('User session or tenant membership is no longer valid.');
  }

  const membership = user.memberships[0];
  req.auth = {
    userId: user.id,
    email: user.email,
    name: user.name,
    tenantId: membership.tenantId,
    tenantName: membership.tenant.name,
    role: membership.role,
  };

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
