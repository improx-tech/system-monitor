import { PrismaClient } from '@prisma/client';

let dbUrl = process.env.DATABASE_URL || '';
if (dbUrl && !dbUrl.includes('connection_limit=')) {
  const separator = dbUrl.includes('?') ? '&' : '?';
  const limit = process.env.PRISMA_CONNECTION_LIMIT || '30';
  const timeout = process.env.PRISMA_POOL_TIMEOUT || '30';
  dbUrl = `${dbUrl}${separator}connection_limit=${limit}&pool_timeout=${timeout}`;
}

export const prisma = new PrismaClient({
  datasources: dbUrl ? { db: { url: dbUrl } } : undefined,
  log: process.env.NODE_ENV === 'development' ? ['query', 'info', 'warn', 'error'] : ['error']
});

