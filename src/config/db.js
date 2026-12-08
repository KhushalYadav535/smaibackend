import { PrismaClient } from '@prisma/client';
import { env } from './env.js';

function buildResilientDatabaseUrl(rawUrl) {
  if (!rawUrl) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has('connect_timeout')) {
      parsed.searchParams.set('connect_timeout', '30');
    }
    if (!parsed.searchParams.has('pool_timeout')) {
      parsed.searchParams.set('pool_timeout', '30');
    }
    if (!parsed.searchParams.has('connection_limit')) {
      parsed.searchParams.set('connection_limit', '16');
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

const globalForPrisma = globalThis;
const resilientUrl = buildResilientDatabaseUrl(env.databaseUrl || process.env.DATABASE_URL);

export const prisma =
  globalForPrisma.__prismaClient ||
  new PrismaClient({
    ...(resilientUrl ? { datasources: { db: { url: resilientUrl } } } : {}),
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    transactionOptions: {
      maxWait: 15000,
      timeout: 35000,
    },
  });

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.__prismaClient = prisma;
}

export default prisma;
