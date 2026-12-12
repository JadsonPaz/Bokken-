import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

export type WriteClient = PrismaClient | Prisma.TransactionClient;

export function inTransaction<T>(db: WriteClient, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return '$transaction' in db ? db.$transaction(write) : write(db);
}
