import { questionSnapshotSchema } from '@bokken/shared';
import { db } from '../db/index.js';
import { acknowledge, type Correction } from '../db/offline.js';
import { ActiveAccountChangedError } from '../db/contentSync.js';
import { ApiError, request } from './api.js';

export async function pushChanges(userId: string, token: string) {
  if (navigator.locks) {
    return navigator.locks.request('bokken-writes-' + userId, () => drainChanges(userId, token));
  }
  return drainChanges(userId, token);
}

async function drainChanges(userId: string, token: string) {
  while (true) {
    const change = await db.changes.where('userId').equals(userId).first();
    if (!change) return;
    if ((await db.session.get('active_session'))?.token !== token) throw new ActiveAccountChangedError();
    if (change.conflict) throw Error(change.conflict.message);
    const result = await request<{version: string; revisionId?: string}>('/sync/changes', {
      method: 'POST', body: JSON.stringify(change)
    }, token).catch(async error => {
      if (error instanceof ApiError && [404, 409].includes(error.status)) {
        await db.changes.where('[userId+key]').equals([userId,change.key]).modify({
          conflict: { message: error.message, current: error.details?.current }
        });
      }
      throw error;
    });
    if (!result?.version || !Number.isFinite(Date.parse(result.version))) throw Error('Confirmação inválida.');
    await acknowledge(change, result.version, result.revisionId);
  }
}

export async function prepareCorrections(userId: string, token: string) {
  const rows = await db.questions.where('userId').equals(userId).toArray();
  const keys = await db.corrections.bulkGet(rows.map(q => [userId,q.id]));
  const missing = rows.filter((q,i) => !q.deletedAt && keys[i]?.updatedAt !== q.updatedAt);
  for (let i = 0; i < missing.length; i += 100) {
    const ids = missing.slice(i,i+100).map(q => q.id);
    const results = await request<Correction[]>('/sync/corrections', { method:'POST', body: JSON.stringify(ids) }, token);
    await db.transaction('rw', db.questions, db.corrections, db.session, async () => {
      if ((await db.session.get('active_session'))?.token !== token) throw new ActiveAccountChangedError();
      for (const {id,updatedAt,revisionId,snapshot} of results) {
        if ((await db.questions.get([userId,id]))?.updatedAt === updatedAt) {
          await db.corrections.put({ userId,id,updatedAt,revisionId,snapshot: questionSnapshotSchema.parse(snapshot) });
        }
      }
    });
  }
}

export async function syncPractice(userId: string, token: string) {
  const rows = await request<Array<{ id: string; idempotencyKey: string | null; questionId: string; clientCreatedAt: string; isCorrect: boolean }>>('/sync/practice', {}, token);
  await db.transaction('rw', db.session, db.practice, async () => {
    if ((await db.session.get('active_session'))?.token !== token) throw new ActiveAccountChangedError();
    await db.practice.where('userId').equals(userId).delete();
    await db.practice.bulkPut(rows.map(row => ({ ...row, userId, id: row.idempotencyKey ?? row.id })));
  });
}
