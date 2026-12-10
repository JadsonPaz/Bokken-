import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import { afterEach, describe, it } from 'node:test';
import { QuestionType, type SafeUser } from '@bokken/shared';
import { BokkenDatabase, type LocalSession } from '../db/index.js';
import { createOperationId, enqueueForActiveAccount, recoverStaleProcessingForActiveAccount } from '../db/outbox.js';
import { pushPendingForActiveAccount } from '../services/outboxSync.js';

import { reconcileSession } from '../db/sessionValidation.js';

const databases: BokkenDatabase[] = [];
function makeDatabase() {
  const database = new BokkenDatabase(`BokkenOutboxSync-${crypto.randomUUID()}`);
  databases.push(database);
  return database;
}
function localSession(userId: string, token = `token-${userId}`): LocalSession {
  const user: SafeUser = { id: userId, name: 'User', email: `${userId}@example.invalid`, timezone: 'UTC', createdAt: new Date().toISOString() };
  return { key: 'active_session', userId, token, user, savedAt: Date.now() };
}
afterEach(async () => {
  const opened = databases.splice(0);
  const names = opened.map(database => database.name);
  for (const database of opened) database.close();
  for (const name of names) await Dexie.delete(name);
});

describe('Push durável da outbox', () => {
  it('envia somente operações do usuário ativo em ordem por sessão e confirma após resposta do servidor', async () => {
    const database = makeDatabase();
    const userId = crypto.randomUUID(); const otherUserId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const ids: string[] = [];
    for (const operation of [
      { operation: 'ANSWER_QUESTION' as const, sessionId, sessionQuestionId: crypto.randomUUID(), answer: { type: QuestionType.DISCURSIVE, assessment: 'CORRECT' as const, timeSpentSeconds: 1 } },
      { operation: 'SKIP_QUESTION' as const, sessionId, sessionQuestionId: crypto.randomUUID() },
      { operation: 'COMPLETE_SESSION' as const, sessionId }
    ]) {
      const id = createOperationId(); ids.push(id);
      await enqueueForActiveAccount({ id, idempotencyKey: id, ...operation } as any, database);
    }
    await database.session.put(localSession(otherUserId));
    const otherId = createOperationId();
    await enqueueForActiveAccount({ id: otherId, idempotencyKey: otherId, operation: 'COMPLETE_SESSION', sessionId: crypto.randomUUID() }, database);
    await database.session.put(localSession(userId));

    const calls: string[] = [];
    const result = await pushPendingForActiveAccount(async (token, operations) => {
      assert.equal(token, `token-${userId}`);
      assert.equal(operations.length, 1, 'uma operação por sessão pode avançar por rodada');
      const operation = operations[0] as any;
      assert.equal('userId' in operation, false);
      calls.push(operation.idempotencyKey);
      return { results: [{ idempotencyKey: operation.idempotencyKey, status: 'SYNCED', result: {}, error: null }] };
    }, database);

    assert.deepEqual(calls, ids);
    assert.equal(result.operationsSynced, 3);
    assert.equal(result.conflicts, 0);
    assert.equal((await database.outbox.get([userId, ids[0]]))?.status, 'SYNCED');
    assert.equal((await database.outbox.get([otherUserId, otherId]))?.status, 'PENDING_SYNC');
  });

  it('preserva operações e devolve PROCESSING para PENDING_SYNC em falha de rede', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const id = createOperationId();
    await enqueueForActiveAccount({ id, idempotencyKey: id, operation: 'COMPLETE_SESSION', sessionId: crypto.randomUUID() }, database);
    await assert.rejects(pushPendingForActiveAccount(async () => { throw new Error('network timeout'); }, database), /network timeout/);
    const operation = await database.outbox.get([userId, id]);
    assert.equal(operation?.status, 'PENDING_SYNC');
    assert.equal(operation?.idempotencyKey, id);
    assert.match(operation?.lastError ?? '', /network timeout/);
  });

  it('mantém conflito e bloqueia conclusão posterior da mesma sessão', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID(); const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const skipId = createOperationId();
    const completeId = createOperationId();
    await enqueueForActiveAccount({ id: skipId, idempotencyKey: skipId, operation: 'SKIP_QUESTION', sessionId, sessionQuestionId: crypto.randomUUID() }, database);
    await enqueueForActiveAccount({ id: completeId, idempotencyKey: completeId, operation: 'COMPLETE_SESSION', sessionId }, database);
    const result = await pushPendingForActiveAccount(async (_token, operations) => ({
      results: [{ idempotencyKey: (operations[0] as any).idempotencyKey, status: 'CONFLICT', result: null, error: 'session conflict' }]
    }), database);
    assert.equal(result.conflicts, 1);
    assert.equal((await database.outbox.get([userId, skipId]))?.status, 'CONFLICT');
    assert.equal((await database.outbox.get([userId, completeId]))?.status, 'PENDING_SYNC');
  });

  it('não inicia dois pushes simultâneos na mesma instância de IndexedDB', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const id = createOperationId();
    await enqueueForActiveAccount({ id, idempotencyKey: id, operation: 'COMPLETE_SESSION', sessionId: crypto.randomUUID() }, database);
    let release!: () => void;
    let calls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const first = pushPendingForActiveAccount(async (_token, operations) => {
      calls++;
      markStarted();
      await new Promise<void>(resolve => { release = resolve; });
      const key = (operations[0] as any).idempotencyKey;
      return { results: [{ idempotencyKey: key, status: 'SYNCED', result: {}, error: null }] };
    }, database);
    await started;
    const second = await pushPendingForActiveAccount(async () => { calls++; return { results: [] }; }, database);
    assert.equal(second.busy, true);
    release();
    await first;
    assert.equal(calls, 1);
  });

  it('não confirma operação antiga sob outra conta e recupera PROCESSING ao retornar à conta proprietária', async () => {
    const database = makeDatabase(); const userA = crypto.randomUUID(); const userB = crypto.randomUUID();
    const sessionId = crypto.randomUUID(); const id = createOperationId();
    await database.session.put(localSession(userA));
    await enqueueForActiveAccount({ id, idempotencyKey: id, operation: 'COMPLETE_SESSION', sessionId }, database);

    await pushPendingForActiveAccount(async (_token, operations) => {
      assert.equal((operations[0] as any).idempotencyKey, id);
      await database.session.put(localSession(userB));
      return { results: [{ idempotencyKey: id, status: 'SYNCED', result: {}, error: null }] };
    }, database);
    assert.equal((await database.outbox.get([userA, id]))?.status, 'PROCESSING');

    await database.session.put(localSession(userA));
    assert.equal(await recoverStaleProcessingForActiveAccount(Date.now() + 1, database), 1);
    const replay = await pushPendingForActiveAccount(async (_token, operations) => ({
      results: [{ idempotencyKey: (operations[0] as any).idempotencyKey, status: 'SYNCED', result: {}, error: null }]
    }), database);
    assert.equal(replay.operationsSynced, 1);
    assert.equal((await database.outbox.get([userA, id]))?.status, 'SYNCED');
  });
});

it('preserva a sessão atual após validações tardias da sessão anterior', async () => {
  const db = makeDatabase();
  const previous = localSession(crypto.randomUUID());
  const next = localSession(previous.userId, 'renewed');
  await db.session.put(next);
  await reconcileSession(previous, null, db);
  assert.deepEqual(await db.session.get('active_session'), next);
  await db.session.delete('active_session');
  await reconcileSession(previous, previous.user, db);
  assert.equal(await db.session.count(), 0);
});

it('vincula a confirmação ao proprietário do lote mesmo com IDs locais iguais', async () => {
  const db = makeDatabase();
  const a = localSession(crypto.randomUUID());
  const b = localSession(crypto.randomUUID());
  const id = createOperationId();
  await db.session.put(a);
  await enqueueForActiveAccount({id, idempotencyKey:id, operation:'COMPLETE_SESSION', sessionId:crypto.randomUUID()}, db);
  const result = await pushPendingForActiveAccount(async () => {
    const row = await db.outbox.get([a.userId,id]);
    assert.ok(row);
    await db.session.put(b);
    await db.outbox.put({...row, userId:b.userId});
    return {results:[{idempotencyKey:id, status:'SYNCED', result:{}, error:null}]};
  }, db);
  assert.equal(result.operationsSynced, 0);
  assert.equal((await db.outbox.get([b.userId,id]))?.status, 'PROCESSING');
});
