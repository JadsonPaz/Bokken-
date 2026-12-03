import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '@prisma/client';
import { QuestionType } from '@bokken/shared';
import { FocusService } from '../services/focusService.js';
import { SubjectService } from '../services/subjectService.js';
import { QuestionService } from '../services/questionService.js';
import { ContentSyncService } from '../services/contentSyncService.js';
import { recordContentChange } from '../services/contentSyncRecorder.js';
import { ContentSyncEntityType, ContentSyncOperation } from '@prisma/client';

const databaseUrl = process.env.QUIZ_TEST_DATABASE_URL;

function createDeferred() {
  let resolve!: () => void;
  let reject!: (err: any) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Content sync — concorrência real PostgreSQL', { skip: !databaseUrl }, () => {
  let db: PrismaClient;
  let dbClientA: PrismaClient;
  let dbClientB: PrismaClient;

  before(async () => {
    assert.ok(databaseUrl);
    const url = new URL(databaseUrl);
    const databaseName = url.pathname.replace(/^\//, '');
    assert.match(databaseName, /(?:test|disposable)/i, 'A integração deve usar banco descartável.');
    assert.notEqual(databaseName.toLowerCase(), 'bokken_db', 'A integração recusa o banco de desenvolvimento.');
    assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.port === '5433', 'O teste aceita somente o PostgreSQL Docker local na porta 5433.');

    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    dbClientA = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    dbClientB = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

    await Promise.all([db.$connect(), dbClientA.$connect(), dbClientB.$connect()]);
    const [target] = await db.$queryRaw<Array<{ database: string; port: number; user: string }>>`SELECT current_database() AS database, inet_server_port() AS port, current_user AS user`;
    assert.equal(target.database, databaseName);
    assert.equal(Number(target.port), 5432);
    assert.ok(target.user.length > 0);
  });

  after(async () => {
    // Each run owns distinct UUIDs. Keep the immutable revision fixtures.
    await Promise.all([
      db?.$disconnect(),
      dbClientA?.$disconnect(),
      dbClientB?.$disconnect()
    ]);
  });

  async function createUser(prefix = 'concurrency') {
    const id = crypto.randomUUID();
    await db.user.create({
      data: {
        id,
        email: `${prefix}-${id}@example.invalid`,
        name: `${prefix} user`,
        passwordHash: 'not-a-login',
        timezone: 'UTC'
      }
    });
    return id;
  }

  it('1. Criação de matéria concorrente com exclusão do foco pai nunca deixa matéria ativa órfã', async () => {
    const userId = await createUser('subj-focus-race');
    const focusServiceA = new FocusService(dbClientA);
    const focusServiceB = new FocusService(dbClientB);
    const subjectServiceB = new SubjectService(dbClientB);

    // Cria o foco inicial
    const focus = await focusServiceA.createFocus(userId, { name: 'Foco para teste de concorrência' });

    // Cenário de concorrência:
    // Transação 1 tenta excluir o foco
    // Transação 2 tenta criar uma matéria no mesmo foco
    // Ambas executam concorrentemente via Promise.allSettled
    const results = await Promise.allSettled([
      focusServiceA.deleteFocus(focus.id, userId),
      subjectServiceB.createSubject(userId, { focusId: focus.id, name: 'Matéria concorrente' })
    ]);

    // Invariante de integridade:
    // Em qualquer ordem de resolução:
    // - Ou a matéria foi criada ANTES da exclusão ser processada, caso em que o soft delete em cascata DEVE ter deletado a matéria também.
    // - Ou a exclusão foi processada primeiro, caso em que a criação da matéria DEVE ter falhado com 404 (foco não encontrado ou não pertence ao usuário).
    // NUNCA pode existir uma matéria ativa (deletedAt = null) cujo foco pai está excluído (deletedAt != null)!
    const activeSubjects = await db.subject.findMany({
      where: {
        focusId: focus.id,
        deletedAt: null
      }
    });

    const focusInDb = await db.focus.findUniqueOrThrow({ where: { id: focus.id } });
    assert.ok(focusInDb.deletedAt !== null, 'O foco deve estar marcado como excluído');
    assert.equal(
      activeSubjects.length,
      0,
      `Invariante violado: existem ${activeSubjects.length} matérias ativas órfãs sob um foco excluído!`
    );

    // Valida o feed de sincronização
    const syncService = new ContentSyncService(db);
    const pullResult = await syncService.pull(userId, undefined, 50);

    // Se a matéria foi criada, ela deve ter sido tombstoned após a exclusão do foco
    const subjectUpsert = pullResult.changes.find(c => c.kind === 'SUBJECT_UPSERT');
    if (subjectUpsert) {
      const subjectTombstone = pullResult.changes.find(c => c.kind === 'SUBJECT_TOMBSTONE');
      assert.ok(subjectTombstone, 'Se uma matéria foi criada, ela deve possuir tombstone após a exclusão do foco');
    }
  });

  it('2. Criação de pergunta concorrente com exclusão da matéria pai nunca deixa pergunta ativa órfã', async () => {
    const userId = await createUser('q-subj-race');
    const focusService = new FocusService(db);
    const subjectServiceA = new SubjectService(dbClientA);
    const questionServiceB = new QuestionService(dbClientB);

    const focus = await focusService.createFocus(userId, { name: 'Foco Q-Subj' });
    const subject = await subjectServiceA.createSubject(userId, { focusId: focus.id, name: 'Matéria Q-Subj' });

    // Executa concorrentemente exclusão da matéria e criação de pergunta
    const results = await Promise.allSettled([
      subjectServiceA.deleteSubject(subject.id, userId),
      questionServiceB.createQuestion(userId, {
        subjectId: subject.id,
        type: QuestionType.MULTIPLE_CHOICE,
        statement: 'Pergunta concorrente com exclusão da matéria?',
        options: [
          { text: 'A', isCorrect: true },
          { text: 'B', isCorrect: false }
        ]
      })
    ]);

    // Invariante de integridade:
    // Nunca pode existir pergunta ativa (deletedAt = null) vinculada a matéria excluída
    const activeQuestions = await db.question.findMany({
      where: {
        subjectId: subject.id,
        deletedAt: null
      }
    });

    const subjectInDb = await db.subject.findUniqueOrThrow({ where: { id: subject.id } });
    assert.ok(subjectInDb.deletedAt !== null, 'A matéria deve estar marcada como excluída');
    assert.equal(
      activeQuestions.length,
      0,
      `Invariante violado: existem ${activeQuestions.length} perguntas ativas órfãs sob uma matéria excluída!`
    );
  });

  it('3. Gravações paralelas no ContentSyncState geram sequências estritamente contínuas e sem duplicatas', async () => {
    const userId = await createUser('seq-concurrency');

    // Dispara 20 gravações concorrentes de eventos para o mesmo usuário
    const parallelCount = 20;
    const promises = Array.from({ length: parallelCount }, (_, i) => {
      const client = i % 2 === 0 ? dbClientA : dbClientB;
      return client.$transaction(async (tx) => {
        return recordContentChange(tx, {
          userId,
          entityType: ContentSyncEntityType.FOCUS,
          operation: ContentSyncOperation.UPSERT,
          entityId: crypto.randomUUID(),
          payload: { focus: { id: crypto.randomUUID(), name: `Paralelo ${i}` } }
        });
      });
    });

    const results = await Promise.all(promises);
    assert.equal(results.length, parallelCount);

    // Consulta os registros persistidos
    const changes = await db.contentSyncChange.findMany({
      where: { userId },
      orderBy: { sequence: 'asc' }
    });

    assert.equal(changes.length, parallelCount, 'Todos os eventos devem ter sido persistidos');

    // Valida sequência contígua 1..N sem gaps e sem duplicatas
    const sequences = changes.map(c => Number(c.sequence));
    const uniqueSequences = new Set(sequences);
    assert.equal(uniqueSequences.size, parallelCount, 'Não deve haver sequências duplicadas');

    for (let i = 0; i < parallelCount; i++) {
      assert.equal(sequences[i], i + 1, `Sequência esperada na posição ${i} era ${i + 1}, obteve ${sequences[i]}`);
    }

    // Valida o estado final do lastSequence
    const state = await db.contentSyncState.findUniqueOrThrow({ where: { userId } });
    assert.equal(Number(state.lastSequence), parallelCount, 'lastSequence deve corresponder exatamente ao total de eventos');
  });

  it('4. Operações concorrentes de usuários diferentes mantêm isolamento estrito de sequências e feeds', async () => {
    const user1 = await createUser('user1-parallel');
    const user2 = await createUser('user2-parallel');

    // Executa operações simultâneas intercaladas entre user1 e user2
    const operationsPerUser = 10;
    const allOps = [];

    for (let i = 0; i < operationsPerUser; i++) {
      const now = new Date().toISOString();
      const id1 = crypto.randomUUID();
      const id2 = crypto.randomUUID();
      allOps.push(
        dbClientA.$transaction(tx => recordContentChange(tx, {
          userId: user1,
          entityType: ContentSyncEntityType.FOCUS,
          operation: ContentSyncOperation.UPSERT,
          entityId: id1,
          payload: { focus: { id: id1, name: `User1-${i}`, description: null, color: null, createdAt: now, updatedAt: now } }
        })),
        dbClientB.$transaction(tx => recordContentChange(tx, {
          userId: user2,
          entityType: ContentSyncEntityType.FOCUS,
          operation: ContentSyncOperation.UPSERT,
          entityId: id2,
          payload: { focus: { id: id2, name: `User2-${i}`, description: null, color: null, createdAt: now, updatedAt: now } }
        }))
      );
    }

    await Promise.all(allOps);

    // Valida feed de cada usuário
    const state1 = await db.contentSyncState.findUniqueOrThrow({ where: { userId: user1 } });
    const state2 = await db.contentSyncState.findUniqueOrThrow({ where: { userId: user2 } });

    assert.equal(Number(state1.lastSequence), operationsPerUser);
    assert.equal(Number(state2.lastSequence), operationsPerUser);

    const changes1 = await db.contentSyncChange.findMany({ where: { userId: user1 } });
    const changes2 = await db.contentSyncChange.findMany({ where: { userId: user2 } });

    assert.equal(changes1.length, operationsPerUser);
    assert.equal(changes2.length, operationsPerUser);

    assert.ok(changes1.every(c => c.userId === user1), 'Nenhum evento de user2 deve vazar para user1');
    assert.ok(changes2.every(c => c.userId === user2), 'Nenhum evento de user1 deve vazar para user2');

    // Valida que o pull de cada usuário retorna apenas seus eventos
    const syncService = new ContentSyncService(db);
    const page1 = await syncService.pull(user1, undefined, 50);
    const page2 = await syncService.pull(user2, undefined, 50);

    assert.equal(page1.changes.length, operationsPerUser);
    assert.equal(page2.changes.length, operationsPerUser);
  });

  it('5. Sincronização determinística com barreira: createSubject segura lock FOR SHARE, deleteFocus aguarda e cascata remove a matéria criada', async () => {
    const userId = await createUser('barrier-share-first');
    const focus = await new FocusService(db).createFocus(userId, { name: 'Foco Barreira 1' });

    const barrierChecked = createDeferred();
    const barrierProceed = createDeferred();

    // T1 mantém FOR SHARE; a criação real via SubjectService/Repository usa outro
    // cliente e grava também o evento no mesmo commit.
    const t1Promise = dbClientA.$transaction(async (tx) => {
      const activeFocus = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM foci
        WHERE id = ${focus.id}::uuid
          AND "userId" = ${userId}::uuid
          AND "deletedAt" IS NULL
        FOR SHARE
      `;
      assert.equal(activeFocus.length, 1);

      barrierChecked.resolve();
      await barrierProceed.promise;
    });
    await barrierChecked.promise;

    const subject = await new SubjectService(dbClientB).createSubject(userId, {
      focusId: focus.id, name: 'Matéria criada pelo caminho real'
    });
    const subjectUpsert = await db.contentSyncChange.findFirst({
      where: { userId, entityType: 'SUBJECT', entityId: subject.id, operation: 'UPSERT' }
    });
    assert.ok(subjectUpsert, 'A criação real deve gravar o UPSERT no feed.');

    let t2FinishedBeforeT1 = false;
    const t2Promise = (async () => {
      const focusService = new FocusService(dbClientB);
      const res = await focusService.deleteFocus(focus.id, userId);
      t2FinishedBeforeT1 = true;
      return res;
    })();

    // T2 é a exclusão real: deve aguardar o lock mantido pela barreira.
    await new Promise(r => setTimeout(r, 50));
    assert.equal(t2FinishedBeforeT1, false, 'T2 (deleteFocus) DEVE estar bloqueado esperando T1 liberar o lock FOR SHARE');

    // Libera T1 para finalizar inserção e commit
    barrierProceed.resolve();

    await Promise.all([t1Promise, t2Promise]);

    // Depois do commit da exclusão, o conteúdo e o feed devem refletir a mesma cascata.
    const activeSubjects = await db.subject.findMany({
      where: { focusId: focus.id, deletedAt: null }
    });
    assert.equal(activeSubjects.length, 0, 'Matéria deve ter sido deletada em cascata por T2 que aguardou T1');

    const softDeletedSubjects = await db.subject.findMany({
      where: { focusId: focus.id, deletedAt: { not: null } }
    });
    assert.equal(softDeletedSubjects.length, 1, 'Matéria criada deve estar soft-deleted');
    const page = await new ContentSyncService(db).pull(userId, undefined, 50);
    const subjectEvents = page.changes.filter(change =>
      change.kind === 'SUBJECT_UPSERT'
        ? change.subject.id === subject.id
        : change.kind === 'SUBJECT_TOMBSTONE' && change.id === subject.id
    );
    assert.deepEqual(subjectEvents.map(change => change.kind), ['SUBJECT_UPSERT', 'SUBJECT_TOMBSTONE']);
    const storedSubject = await db.subject.findUniqueOrThrow({ where: { id: subject.id } });
    assert.ok(storedSubject.deletedAt, 'O estado final do registro deve corresponder ao tombstone.');
  });

  it('6. Sincronização determinística com barreira: deleteFocus segura lock exclusivo, força createSubject a esperar e rejeitar com 404', async () => {
    const userId = await createUser('barrier-delete-first');
    const focus = await new FocusService(db).createFocus(userId, { name: 'Foco Barreira 2' });

    const barrierDeleted = createDeferred();
    const barrierProceed = createDeferred();

    // T1: Inicia exclusão do foco com UPDATE (lock exclusivo), pausa antes de commitar
    const t1Promise = dbClientA.$transaction(async (tx) => {
      const now = new Date();
      await tx.focus.updateMany({
        where: { id: focus.id, userId, deletedAt: null },
        data: { deletedAt: now, updatedAt: now }
      });

      // Sinaliza que atualizou o foco
      barrierDeleted.resolve();

      // Aguarda sinal para commitar
      await barrierProceed.promise;
      return true;
    });

    // Aguarda T1 marcar o foco como deletado
    await barrierDeleted.promise;

    // T2: Tenta criar matéria. O SELECT ... FOR SHARE deve bloquear esperando o commit de T1
    let t2FinishedBeforeT1 = false;
    const subjectService = new SubjectService(dbClientB);
    const t2Promise = (async () => {
      try {
        await subjectService.createSubject(userId, { focusId: focus.id, name: 'Matéria concorrente tardia' });
        t2FinishedBeforeT1 = true;
        return 'created';
      } catch (err: any) {
        t2FinishedBeforeT1 = true;
        return err.statusCode;
      }
    })();

    // Dá 50ms para provar que T2 fica BLOQUEADO esperando T1 commitar
    await new Promise(r => setTimeout(r, 50));
    assert.equal(t2FinishedBeforeT1, false, 'T2 (createSubject) DEVE estar bloqueado esperando T1 commitar o UPDATE');

    // Libera T1 para commitar
    barrierProceed.resolve();

    const [t1Result, t2StatusCode] = await Promise.all([t1Promise, t2Promise]);
    assert.equal(t1Result, true);
    assert.equal(t2StatusCode, 404, 'createSubject DEVE falhar com 404 após T1 commitar a exclusão do foco');

    // Invariante final
    const allSubjects = await db.subject.findMany({ where: { focusId: focus.id } });
    assert.equal(allSubjects.length, 0, 'Nenhuma matéria deve ter sido criada sob o foco excluído');
  });

  it('7. Criação real de pergunta com lock compartilhado vence a exclusão da matéria e recebe tombstone', async () => {
    const userId = await createUser('question-create-first');
    const focus = await new FocusService(db).createFocus(userId, { name: 'Foco pergunta primeiro' });
    const subject = await new SubjectService(db).createSubject(userId, { focusId: focus.id, name: 'Matéria pergunta primeiro' });
    const locked = createDeferred();
    const release = createDeferred();

    const lockHolder = dbClientA.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM subjects WHERE id = ${subject.id}::uuid FOR SHARE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;

    const question = await new QuestionService(dbClientB).createQuestion(userId, {
      subjectId: subject.id,
      type: QuestionType.MULTIPLE_CHOICE,
      statement: 'Pergunta criada antes da exclusão?',
      options: [{ text: 'A', isCorrect: true }, { text: 'B', isCorrect: false }]
    });
    assert.ok(await db.contentSyncChange.findFirst({ where: { userId, entityId: question.id, operation: 'UPSERT' } }));

    let deletionFinished = false;
    const deletion = new SubjectService(dbClientB).deleteSubject(subject.id, userId).finally(() => { deletionFinished = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(deletionFinished, false, 'A exclusão deve aguardar o lock compartilhado real.');
    release.resolve();
    await Promise.all([lockHolder, deletion]);

    assert.equal(await db.question.count({ where: { subjectId: subject.id, deletedAt: null } }), 0);
    const page = await new ContentSyncService(db).pull(userId, undefined, 50);
    assert.deepEqual(page.changes.filter(c => c.kind === 'QUESTION_UPSERT' || c.kind === 'QUESTION_TOMBSTONE')
      .filter(c => c.kind === 'QUESTION_UPSERT' ? c.question.id === question.id : c.id === question.id)
      .map(c => c.kind), ['QUESTION_UPSERT', 'QUESTION_TOMBSTONE']);
  });

  it('8. Exclusão real da matéria vence a criação concorrente de pergunta e não gera UPSERT órfão', async () => {
    const userId = await createUser('question-delete-first');
    const focus = await new FocusService(db).createFocus(userId, { name: 'Foco exclusão pergunta' });
    const subject = await new SubjectService(db).createSubject(userId, { focusId: focus.id, name: 'Matéria exclusão pergunta' });
    const locked = createDeferred();
    const release = createDeferred();

    const lockHolder = dbClientA.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM subjects WHERE id = ${subject.id}::uuid FOR UPDATE`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;

    let deleteFinished = false;
    const deletion = new SubjectService(dbClientB).deleteSubject(subject.id, userId).finally(() => { deleteFinished = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(deleteFinished, false, 'A exclusão real deve estar esperando o lock da barreira.');

    let createFinished = false;
    const creation = new QuestionService(dbClientA).createQuestion(userId, {
      subjectId: subject.id,
      type: QuestionType.MULTIPLE_CHOICE,
      statement: 'Pergunta que deve ser rejeitada',
      options: [{ text: 'A', isCorrect: true }, { text: 'B', isCorrect: false }]
    }).then(value => ({ value }), error => ({ error })).finally(() => { createFinished = true; });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(createFinished, false, 'A criação deve aguardar a exclusão enfileirada no lock.');

    release.resolve();
    await Promise.all([lockHolder, deletion]);
    const createResult = await creation;
    assert.ok('error' in createResult && createResult.error.statusCode === 404);
    assert.equal(await db.question.count({ where: { subjectId: subject.id, deletedAt: null } }), 0);

    const page = await new ContentSyncService(db).pull(userId, undefined, 50);
    assert.equal(page.changes.some(c => c.kind === 'QUESTION_UPSERT' && c.question.subjectId === subject.id), false);
    assert.equal(page.changes.some(c => c.kind === 'SUBJECT_TOMBSTONE' && c.id === subject.id), true);
  });
});
