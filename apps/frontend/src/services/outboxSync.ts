import { request } from './api.js';
import { outboxPushResponseSchema, type OutboxPushResult } from '@bokken/shared';
import type { BokkenDatabase } from '../db/index.js';
import { db } from '../db/index.js';
import {
  claimPendingForActiveAccount,
  recoverStaleProcessingForActiveAccount,
  transitionForActiveAccount
} from '../db/outbox.js';
import type { LocalOutboxOperation } from '../db/types.js';
import { getQuiz } from './quizApi.js';
import { persistServerQuizSessionForActiveAccount } from '../db/quizSessions.js';

export type OutboxPushFetcher = (token: string, operations: unknown[]) => Promise<unknown>;
const runningDatabases = new WeakSet<BokkenDatabase>();

async function sendOutbox(token: string, operations: unknown[]): Promise<unknown> {
  return request<{ results: OutboxPushResult[] }>('/sync/push', {
    method: 'POST',
    body: JSON.stringify({ operations })
  }, token);
}

function toWireOperation(operation: LocalOutboxOperation): Record<string, unknown> {
  switch (operation.operation) {
    case 'ANSWER_QUESTION':
      return {
        operation: operation.operation,
        studiedAt: new Date(operation.createdAt).toISOString(),
        idempotencyKey: operation.idempotencyKey,
        sessionId: operation.sessionId,
        sessionQuestionId: operation.sessionQuestionId,
        answer: operation.answer
      };
    case 'SKIP_QUESTION':
      return {
        operation: operation.operation,
        studiedAt: new Date(operation.createdAt).toISOString(),
        idempotencyKey: operation.idempotencyKey,
        sessionId: operation.sessionId,
        sessionQuestionId: operation.sessionQuestionId
      };
    case 'COMPLETE_SESSION':
      return {
        operation: operation.operation,
        studiedAt: new Date(operation.createdAt).toISOString(),
        idempotencyKey: operation.idempotencyKey,
        sessionId: operation.sessionId
      };
  }
}

export interface OutboxSyncResult {
  operationsSent: number;
  operationsSynced: number;
  conflicts: number;
  retryPending: boolean;
  busy: boolean;
}

/** Pushes only active-account operations, one dependency layer at a time. */
export async function pushPendingForActiveAccount(
  fetchBatch: OutboxPushFetcher = sendOutbox,
  database: BokkenDatabase = db,
  batchSize = 50
): Promise<OutboxSyncResult> {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new RangeError('O lote de operações deve estar entre 1 e 100.');
  }
  if (runningDatabases.has(database)) {
    return { operationsSent: 0, operationsSynced: 0, conflicts: 0, retryPending: false, busy: true };
  }

  runningDatabases.add(database);
  const result: OutboxSyncResult = { operationsSent: 0, operationsSynced: 0, conflicts: 0, retryPending: false, busy: false };
  try {
    for (let round = 0; round < 100; round++) {
      await recoverStaleProcessingForActiveAccount(undefined, database);
      const batch = await claimPendingForActiveAccount(batchSize, database);
      if (!batch || batch.operations.length === 0) break;
      result.operationsSent += batch.operations.length;

      let response: unknown;
      try {
        response = await fetchBatch(batch.token, batch.operations.map(toWireOperation));
      } catch (error) {
        await Promise.all(batch.operations.map(operation => transitionForActiveAccount(
          operation.id, 'PROCESSING', 'PENDING_SYNC', { error: messageOf(error) }, database, batch.userId
        )));
        throw error;
      }

      const parsedResponse = outboxPushResponseSchema.safeParse(response);
      const requestedKeys = new Set(batch.operations.map(operation => operation.idempotencyKey));
      const results = parsedResponse.success ? parsedResponse.data.results : [];
      if (!parsedResponse.success || results.length !== requestedKeys.size || results.some(item => !requestedKeys.has(item.idempotencyKey))) {
        await Promise.all(batch.operations.map(operation => transitionForActiveAccount(
          operation.id, 'PROCESSING', 'PENDING_SYNC', { error: 'Resposta inválida do servidor de sincronização.' }, database, batch.userId
        )));
        throw new Error('Resposta inválida do servidor de sincronização.');
      }
      const byKey = new Map<string, OutboxPushResult>(results.map(item => [item.idempotencyKey, item]));

      for (const operation of batch.operations) {
        const item = byKey.get(operation.idempotencyKey);
        if (!item) {
          await transitionForActiveAccount(operation.id, 'PROCESSING', 'PENDING_SYNC', { error: 'Operação não confirmada pelo servidor; será reenviada com a mesma chave.' }, database, batch.userId);
          result.retryPending = true;
          continue;
        }
        if (item.status === 'SYNCED') {
          if (await transitionForActiveAccount(operation.id, 'PROCESSING', 'SYNCED', {}, database, batch.userId)) result.operationsSynced++;
        } else if (item.status === 'CONFLICT') {
          await transitionForActiveAccount(operation.id, 'PROCESSING', 'CONFLICT', { error: item.error }, database, batch.userId);
          result.conflicts++;
        } else {
          await transitionForActiveAccount(operation.id, 'PROCESSING', 'PENDING_SYNC', { error: item.error ?? 'Operação aguardando dependências anteriores.' }, database, batch.userId);
          result.retryPending = true;
        }
      }

      // The local score is provisional. Replace it with the server-recalculated snapshot after confirmed pushes.
      const confirmedSessionIds = new Set(batch.operations
        .filter(operation => byKey.get(operation.idempotencyKey)?.status === 'SYNCED')
        .map(operation => operation.sessionId));
      const active = await database.session.get('active_session');
      if (active?.userId === batch.userId) {
        for (const sessionId of confirmedSessionIds) {
          try {
            const authoritative = await getQuiz(sessionId, batch.token);
            await persistServerQuizSessionForActiveAccount(batch.userId, authoritative, database);
            window.dispatchEvent(new CustomEvent('bokken:quiz-session-updated', { detail: { userId: batch.userId, sessionId } }));
          } catch {
            // The operation is already confirmed. A later online session load can reconcile this cache.
          }
        }
      }

      if (result.retryPending) break;
    }
    return result;
  } finally {
    runningDatabases.delete(database);
  }
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message.slice(0, 500);
  }
  return 'Falha temporária ao sincronizar operações.';
}
