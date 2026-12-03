import 'fake-indexeddb/auto';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import { QuestionType, QuizMode, type ContentSyncPage, type SafeUser } from '@bokken/shared';
import { BokkenDatabase, type LocalSession } from '../db/index.js';
import {
  syncAllContentForActiveAccount,
  resetAccountContentAndCursor
} from '../services/contentSync.js';
import { ActiveAccountChangedError } from '../db/contentSync.js';
import {
  getLocalFoci,
  getLocalFocus,
  getLocalSubjects,
  getLocalSubject,
  getLocalQuestions
} from '../db/contentQueries.js';
import { enqueueForActiveAccount, createOperationId } from '../db/outbox.js';

const openDatabases: BokkenDatabase[] = [];

function makeDatabase() {
  const database = new BokkenDatabase(`BokkenSyncIntegration-${crypto.randomUUID()}`);
  openDatabases.push(database);
  return database;
}

function localSession(userId: string, token = `token-${userId}`): LocalSession {
  const user: SafeUser = {
    id: userId,
    name: `Usuário ${userId}`,
    email: `${userId}@example.invalid`,
    timezone: 'UTC',
    createdAt: new Date().toISOString()
  };
  return { key: 'active_session', userId, token, user, savedAt: Date.now() };
}

afterEach(async () => {
  const databases = openDatabases.splice(0);
  const names = databases.map(database => database.name);
  for (const database of databases) database.close();
  for (const name of names) await Dexie.delete(name);
});

describe('Integração de Sincronização e Fallback Local (Fase B)', () => {
  it('executa sincronização completa paginada (bootstrap) até hasMore === false', async () => {
    const database = makeDatabase();
    const userId = crypto.randomUUID();
    const focusId = crypto.randomUUID();
    const subjectId = crypto.randomUUID();
    const question1Id = crypto.randomUUID();
    const question2Id = crypto.randomUUID();
    const opt1Id = crypto.randomUUID();
    const now = new Date().toISOString();

    await database.session.put(localSession(userId));

    let pageCallCount = 0;
    const fetchPage = async (token: string, cursor: string | null, limit?: number): Promise<ContentSyncPage> => {
      assert.equal(token, `token-${userId}`);
      assert.equal(limit, 100);
      pageCallCount++;

      if (pageCallCount === 1) {
        assert.equal(cursor, null);
        return {
          changes: [
            { kind: 'FOCUS_UPSERT', sequence: '1', focus: { id: focusId, name: 'Foco Inicial', description: 'Desc', color: '#003366', createdAt: now, updatedAt: now } },
            { kind: 'SUBJECT_UPSERT', sequence: '2', subject: { id: subjectId, focusId, name: 'Matéria 1', description: null, createdAt: now, updatedAt: now } },
            { kind: 'QUESTION_UPSERT', sequence: '3', question: { id: question1Id, subjectId, type: QuestionType.MULTIPLE_CHOICE, statement: 'Q1?', options: [{ id: opt1Id, text: 'A', orderIndex: 0 }], createdAt: now, updatedAt: now } }
          ],
          nextCursor: 'cursor-p1',
          hasMore: true
        };
      } else if (pageCallCount === 2) {
        assert.equal(cursor, 'cursor-p1');
        return {
          changes: [
            { kind: 'QUESTION_UPSERT', sequence: '4', question: { id: question2Id, subjectId, type: QuestionType.DISCURSIVE, statement: 'Q2 Discursiva?', options: [], createdAt: now, updatedAt: now } }
          ],
          nextCursor: 'cursor-p2',
          hasMore: false
        };
      }

      throw new Error('Chamada inesperada além de hasMore === false');
    };

    const result = await syncAllContentForActiveAccount(fetchPage, database);

    assert.equal(result.pagesFetched, 2);
    assert.equal(result.totalChanges, 4);
    assert.equal(result.finalCursor, 'cursor-p2');

    // Verifica integridade no Dexie
    const localFoci = await getLocalFoci(userId, database);
    assert.equal(localFoci.length, 1);
    assert.equal(localFoci[0].name, 'Foco Inicial');
    assert.equal(localFoci[0].subjectsCount, 1);
    assert.equal(localFoci[0].questionsCount, 2);

    const localSubject = await getLocalSubject(userId, subjectId, database);
    assert.ok(localSubject);
    assert.equal(localSubject?.questionsCount, 2);

    const localQuestions = await getLocalQuestions(userId, subjectId, { page: 1, limit: 10 }, database);
    assert.equal(localQuestions.total, 2);
    assert.equal(localQuestions.items.length, 2);
    // Gabaritos ocultos
    const firstQ = localQuestions.items[0];
    assert.ok(firstQ);
    assert.equal(firstQ.expectedAnswer, null);
    assert.equal(firstQ.explanation, null);
    if (firstQ.options && firstQ.options.length > 0) {
      assert.equal(firstQ.options[0].isCorrect, false);
    }
  });

  it('recupera de cursor inválido/corrompido resetando conteúdo ativo e recomeçando bootstrap', async () => {
    const database = makeDatabase();
    const userId = crypto.randomUUID();
    const otherUserId = crypto.randomUUID();
    const focusA = crypto.randomUUID();
    const focusB = crypto.randomUUID();
    const focusRestored = crypto.randomUUID();
    const now = new Date().toISOString();

    await database.session.put(localSession(userId));

    // Pré-popula cursor inválido para userId e dados para userId e otherUserId
    await database.syncCursors.put({ userId, scope: 'content', cursor: 'cursor-corrompido', updatedAt: Date.now() });
    await database.foci.put({ userId, id: focusA, name: 'Foco Antigo A', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.foci.put({ userId: otherUserId, id: focusB, name: 'Foco de B', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });

    // Outbox do userId deve ser preservada no reset!
    const opId = createOperationId();
    await enqueueForActiveAccount({
      id: opId,
      idempotencyKey: opId,
      operation: 'COMPLETE_SESSION',
      sessionId: crypto.randomUUID()
    }, database);

    let calls = 0;
    const fetchPage = async (_token: string, cursor: string | null): Promise<ContentSyncPage> => {
      calls++;
      if (calls === 1) {
        assert.equal(cursor, 'cursor-corrompido');
        const err: any = new Error('Cursor de sincronização inválido ou expirado.');
        err.status = 400;
        throw err;
      }
      if (calls === 2) {
        // Segunda chamada deve ser com cursor null após o reset
        assert.equal(cursor, null);
        return {
          changes: [
            { kind: 'FOCUS_UPSERT', sequence: '10', focus: { id: focusRestored, name: 'Foco Restaurado', description: null, color: null, createdAt: now, updatedAt: now } }
          ],
          nextCursor: 'cursor-novo-valido',
          hasMore: false
        };
      }
      throw new Error('Muitas chamadas');
    };

    const result = await syncAllContentForActiveAccount(fetchPage, database);

    assert.equal(result.pagesFetched, 1);
    assert.equal(result.finalCursor, 'cursor-novo-valido');

    // Foco Antigo A foi removido, Foco Restaurado existe
    const fociA = await getLocalFoci(userId, database);
    assert.equal(fociA.length, 1);
    assert.equal(fociA[0].name, 'Foco Restaurado');

    // Foco de B permaneceu intocado
    const fociB = await getLocalFoci(otherUserId, database);
    assert.equal(fociB.length, 1);
    assert.equal(fociB[0].name, 'Foco de B');

    // Outbox de A permaneceu intacta
    const op = await database.outbox.get([userId, opId]);
    assert.ok(op);
    assert.equal(op?.status, 'PENDING_SYNC');
  });

  it('não limpa o cache da nova conta quando o cursor antigo falha após troca de usuário', async () => {
    const database = makeDatabase();
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const focusA = crypto.randomUUID();
    const focusB = crypto.randomUUID();
    const now = new Date().toISOString();
    await database.session.put(localSession(userA));
    await database.syncCursors.put({ userId: userA, scope: 'content', cursor: 'cursor-a', updatedAt: Date.now() });
    await database.foci.put({ userId: userA, id: focusA, name: 'Cache A', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.foci.put({ userId: userB, id: focusB, name: 'Cache B', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });

    await assert.rejects(
      syncAllContentForActiveAccount(async () => {
        await database.session.put(localSession(userB));
        const error: any = new Error('Cursor de sincronização inválido ou expirado.');
        error.status = 400;
        throw error;
      }, database),
      ActiveAccountChangedError
    );

    assert.ok(await database.foci.get([userA, focusA]));
    assert.ok(await database.foci.get([userB, focusB]));
    assert.equal((await database.syncCursors.get([userA, 'content']))?.cursor, 'cursor-a');
  });

  it('fixa a conta durante todas as páginas e não continua uma rodada na conta recém-ativa', async () => {
    const database = makeDatabase();
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const focusA = crypto.randomUUID();
    const focusB = crypto.randomUUID();
    const now = new Date().toISOString();
    await database.session.put(localSession(userA));

    let calls = 0;
    await assert.rejects(
      syncAllContentForActiveAccount(async () => {
        calls++;
        if (calls === 1) {
          await database.session.put(localSession(userB));
          return {
            changes: [{ kind: 'FOCUS_UPSERT', sequence: '1', focus: { id: focusA, name: 'A', description: null, color: null, createdAt: now, updatedAt: now } }],
            nextCursor: 'cursor-a',
            hasMore: true
          };
        }
        return {
          changes: [{ kind: 'FOCUS_UPSERT', sequence: '2', focus: { id: focusB, name: 'B', description: null, color: null, createdAt: now, updatedAt: now } }],
          nextCursor: 'cursor-b',
          hasMore: false
        };
      }, database),
      ActiveAccountChangedError
    );

    assert.equal(calls, 1);
    assert.equal(await database.foci.get([userA, focusA]), undefined);
    assert.equal(await database.foci.get([userB, focusB]), undefined);
    assert.equal(await database.syncCursors.get([userA, 'content']), undefined);
  });

  it('resetAccountContentAndCursor isola por conta e preserva quizSessions e outbox', async () => {
    const database = makeDatabase();
    const user1 = crypto.randomUUID();
    const user2 = crypto.randomUUID();
    const f1Id = crypto.randomUUID();
    const s1Id = crypto.randomUUID();
    const q1Id = crypto.randomUUID();
    const f2Id = crypto.randomUUID();
    const quiz1Id = crypto.randomUUID();
    const now = new Date().toISOString();

    await database.session.put(localSession(user1));

    await database.foci.put({ userId: user1, id: f1Id, name: 'F1', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.subjects.put({ userId: user1, id: s1Id, focusId: f1Id, name: 'S1', description: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.questions.put({ userId: user1, id: q1Id, subjectId: s1Id, type: QuestionType.MULTIPLE_CHOICE, statement: 'Q1?', options: [], createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.syncCursors.put({ userId: user1, scope: 'content', cursor: 'c1', updatedAt: Date.now() });

    await database.foci.put({ userId: user2, id: f2Id, name: 'F2', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.syncCursors.put({ userId: user2, scope: 'content', cursor: 'c2', updatedAt: Date.now() });

    await database.quizSessions.put({ userId: user1, id: quiz1Id, mode: QuizMode.SUBJECT, totalQuestions: 1, startedAt: now, finishedAt: null, createdAt: now, updatedAt: now, state: 'ACTIVE', cachedAt: Date.now() });

    await resetAccountContentAndCursor(database);

    // Dados de user1 apagados exceto quiz
    assert.equal(await database.foci.get([user1, f1Id]), undefined);
    assert.equal(await database.subjects.get([user1, s1Id]), undefined);
    assert.equal(await database.questions.get([user1, q1Id]), undefined);
    assert.equal(await database.syncCursors.get([user1, 'content']), undefined);
    assert.ok(await database.quizSessions.get([user1, quiz1Id]));

    // Dados de user2 totalmente preservados
    assert.ok(await database.foci.get([user2, f2Id]));
    assert.equal((await database.syncCursors.get([user2, 'content']))?.cursor, 'c2');
  });

  it('consultas locais de conteúdo aplicam busca, paginação e isolamento estrito', async () => {
    const database = makeDatabase();
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const focusId = crypto.randomUUID();
    const subjectId = crypto.randomUUID();
    const now = new Date().toISOString();

    await database.session.put(localSession(userA));

    await database.foci.put({ userId: userA, id: focusId, name: 'Foco A', description: null, color: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });
    await database.subjects.put({ userId: userA, id: subjectId, focusId, name: 'Matéria A', description: null, createdAt: now, updatedAt: now, deletedAt: null, cachedAt: Date.now() });

    // 15 questões para testar paginação e busca
    for (let i = 1; i <= 15; i++) {
      const qId = crypto.randomUUID();
      const statement = i === 5 ? 'Questão especial sobre Direito Constitucional' : `Pergunta genérica número ${i}`;
      await database.questions.put({
        userId: userA,
        id: qId,
        subjectId,
        type: QuestionType.MULTIPLE_CHOICE,
        statement,
        options: [{ id: crypto.randomUUID(), text: `Opção ${i}`, orderIndex: 0 }],
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
        updatedAt: now,
        deletedAt: null,
        cachedAt: Date.now()
      });
    }

    // Questão com deletedAt preenchido (não deve aparecer)
    await database.questions.put({
      userId: userA,
      id: crypto.randomUUID(),
      subjectId,
      type: QuestionType.MULTIPLE_CHOICE,
      statement: 'Pergunta excluída',
      options: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: now,
      cachedAt: Date.now()
    });

    // Questão de userB (não deve aparecer para userA)
    await database.questions.put({
      userId: userB,
      id: crypto.randomUUID(),
      subjectId,
      type: QuestionType.MULTIPLE_CHOICE,
      statement: 'Pergunta de outro usuário',
      options: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      cachedAt: Date.now()
    });

    // Paginação: página 1 com limite 10
    const page1 = await getLocalQuestions(userA, subjectId, { page: 1, limit: 10 }, database);
    assert.equal(page1.total, 15);
    assert.equal(page1.totalPages, 2);
    assert.equal(page1.items.length, 10);

    // Paginação: página 2 com limite 10
    const page2 = await getLocalQuestions(userA, subjectId, { page: 2, limit: 10 }, database);
    assert.equal(page2.items.length, 5);

    // Busca textual
    const searchResult = await getLocalQuestions(userA, subjectId, { search: 'Constitucional' }, database);
    assert.equal(searchResult.total, 1);
    assert.equal(searchResult.items[0].statement, 'Questão especial sobre Direito Constitucional');

    // Foco e Matéria
    const focus = await getLocalFocus(userA, focusId, database);
    assert.ok(focus);
    assert.equal(focus?.questionsCount, 15);

    const subjects = await getLocalSubjects(userA, focusId, database);
    assert.equal(subjects.length, 1);
    assert.equal(subjects[0].questionsCount, 15);

    // userB não acessa os dados de userA
    const focusB = await getLocalFocus(userB, focusId, database);
    assert.equal(focusB, null);
    const questionsB = await getLocalQuestions(userB, subjectId, {}, database);
    assert.equal(questionsB.total, 1);
    assert.equal(questionsB.items[0].statement, 'Pergunta de outro usuário');
  });
});
