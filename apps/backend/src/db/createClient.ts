import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

export function createClient(databaseUrl: string) {
  const url = new URL(databaseUrl);
  const schema = url.searchParams.get('schema') ?? 'public';
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error('Schema PostgreSQL inválido.');
  const max = Number(url.searchParams.get('connection_limit') ?? 10);
  const timeout = Number(url.searchParams.get('connect_timeout') ?? 5);
  if (!Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(timeout) || timeout < 0) {
    throw new Error('Configuração inválida do pool PostgreSQL.');
  }
  for (const key of ['schema', 'connection_limit', 'connect_timeout']) url.searchParams.delete(key);
  // Neon uses transaction pooling. Only custom schemas need an explicit search path.
  if (schema !== 'public') {
    url.searchParams.set('options', [url.searchParams.get('options'), '-c search_path="' + schema + '"'].filter(Boolean).join(' '));
  }
  const adapter = new PrismaPg({ connectionString: url.href, max, connectionTimeoutMillis: timeout * 1000 }, { schema });
  return new PrismaClient({ adapter, log: [] });
}
