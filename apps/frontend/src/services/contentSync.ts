import { request } from './api.js';
import { contentSyncPageSchema, type ContentSyncPage } from '@bokken/shared';
import { ActiveAccountChangedError, applyContentSyncPageForActiveAccount } from '../db/contentSync.js';
import { db, type BokkenDatabase } from '../db/index.js';

export type ContentSyncPageFetcher = (token: string, cursor: string | null, limit: number) => Promise<unknown>;

async function fetchContentPage(token: string, cursor: string | null, limit: number): Promise<unknown> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return request<unknown>(`/sync/content?${params.toString()}`, { method: 'GET' }, token);
}

/** Fetches and commits one page. Repeating it after a network interruption resumes from the stored cursor. */
export async function pullNextContentPageForActiveAccount(
  fetchPage: ContentSyncPageFetcher = fetchContentPage,
  database: BokkenDatabase = db,
  limit = 100,
  expectedUserId?: string
): Promise<ContentSyncPage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new RangeError('O limite da página deve estar entre 1 e 200.');

  const auth = await database.transaction('r', database.session, database.syncCursors, async () => {
    const activeSession = await database.session.get('active_session');
    if (!activeSession?.userId || !activeSession.token) throw new Error('É necessário ter uma sessão autenticada local ativa para sincronizar conteúdo.');
    if (expectedUserId && activeSession.userId !== expectedUserId) throw new ActiveAccountChangedError();
    const cursor = await database.syncCursors.get([activeSession.userId, 'content']);
    return { userId: activeSession.userId, token: activeSession.token, cursor: cursor?.cursor ?? null };
  });

  const page = contentSyncPageSchema.parse(await fetchPage(auth.token, auth.cursor, limit));
  return applyContentSyncPageForActiveAccount(auth.userId, auth.cursor, page, database);
}

export interface ContentSyncResult {
  pagesFetched: number;
  totalChanges: number;
  finalCursor: string | null;
}

/** Limpa apenas conteúdo e cursor da conta ativa para reinício controlado do bootstrap */
export async function resetAccountContentAndCursor(
  userIdOrDatabase?: string | BokkenDatabase,
  dbInstance?: BokkenDatabase,
  expectedActiveUserId?: string
): Promise<void> {
  const database = typeof userIdOrDatabase === 'string' ? (dbInstance ?? db) : (userIdOrDatabase ?? db);
  const explicitUserId = typeof userIdOrDatabase === 'string' ? userIdOrDatabase : undefined;
  const targetUserId = explicitUserId || (await database.session.get('active_session'))?.userId;
  if (!targetUserId) throw new Error('É necessário ter uma sessão ativa ou informar o userId.');

  await database.transaction(
    'rw',
    [database.foci,
    database.subjects,
    database.questions,
    database.syncCursors,
    database.changes,
    database.corrections,
    database.session,
    ], async () => {
      if (expectedActiveUserId) {
        const activeSession = await database.session.get('active_session');
        if (activeSession?.userId !== expectedActiveUserId || targetUserId !== expectedActiveUserId) {
          throw new ActiveAccountChangedError();
        }
      }
      if (await database.changes.where('userId').equals(targetUserId).count()) throw Error('Há alterações locais em andamento.');
      await database.corrections.where('userId').equals(targetUserId).delete();
      await database.foci.where('userId').equals(targetUserId).delete();
      await database.subjects.where('userId').equals(targetUserId).delete();
      await database.questions.where('userId').equals(targetUserId).delete();
      await database.syncCursors.delete([targetUserId, 'content']);
    }
  );
}

/** Executa o pull de todas as páginas pendentes até hasMore ser falso */
export async function syncAllContentForActiveAccount(
  fetchPage: ContentSyncPageFetcher = fetchContentPage,
  database: BokkenDatabase = db,
  limit = 100
): Promise<ContentSyncResult> {
  const initialSession = await database.session.get('active_session');
  if (!initialSession?.userId || !initialSession.token) {
    throw new Error('É necessário ter uma sessão autenticada local ativa para sincronizar conteúdo.');
  }
  const expectedUserId = initialSession.userId;
  let pagesFetched = 0;
  let totalChanges = 0;
  let finalCursor: string | null = null;
  let hasMore = true;
  let hasResetCorruptCursor = false;

  while (hasMore) {
    let page: ContentSyncPage;
    try {
      page = await pullNextContentPageForActiveAccount(fetchPage, database, limit, expectedUserId);
    } catch (err: any) {
      const isInvalidCursor = !hasResetCorruptCursor && (
        (err instanceof Error && err.message.toLowerCase().includes('cursor de sincronização inválido')) ||
        (err?.status === 400 && String(err?.message || '').toLowerCase().includes('cursor'))
      );

      if (isInvalidCursor) {
        hasResetCorruptCursor = true;
        await resetAccountContentAndCursor(expectedUserId, database, expectedUserId);
        page = await pullNextContentPageForActiveAccount(fetchPage, database, limit, expectedUserId);
      } else {
        throw err;
      }
    }

    pagesFetched++;
    totalChanges += page.changes.length;
    finalCursor = page.nextCursor;
    hasMore = page.hasMore;
  }

  return { pagesFetched, totalChanges, finalCursor };
}
