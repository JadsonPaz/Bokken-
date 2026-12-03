import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import Dexie from 'dexie';
import { afterEach, describe, it } from 'node:test';
import { DiscursiveAssessment, QuestionType, QuizMode, QuizQuestionStatus, type QuizSessionDetail, type SafeUser } from '@bokken/shared';
import { BokkenDatabase, type LocalSession } from '../db/index.js';
import { ActiveAccountChangedError } from '../db/contentSync.js';
import { completeOfflineSession, getLocalQuizSessionForActiveAccount, persistOfflineCorrectionPackageForActiveAccount, persistServerQuizSessionForActiveAccount, recordOfflineAnswer, recordOfflineSkip } from '../db/quizSessions.js';
import { createOperationId, enqueueForActiveAccount, transitionForActiveAccount } from '../db/outbox.js';

const databases: BokkenDatabase[] = [];
function makeDatabase() {
  const database = new BokkenDatabase(`BokkenQuizCache-${crypto.randomUUID()}`);
  databases.push(database);
  return database;
}
function localSession(userId: string): LocalSession {
  const user: SafeUser = { id: userId, name: 'User', email: `${userId}@example.invalid`, timezone: 'UTC', createdAt: new Date().toISOString() };
  return { key: 'active_session', userId, token: `token-${userId}`, user, savedAt: Date.now() };
}
function makeQuiz(userId: string, sessionId: string): QuizSessionDetail {
  const questionId1 = crypto.randomUUID(); const questionId2 = crypto.randomUUID(); const questionId3 = crypto.randomUUID();
  const optionA = crypto.randomUUID(); const optionB = crypto.randomUUID();
  const now = new Date().toISOString();
  return {
    id: sessionId, userId, mode: QuizMode.SUBJECT, totalQuestions: 3, totalCorrect: 1, totalIncorrect: 0,
    durationSeconds: 30, startedAt: now, finishedAt: null, createdAt: now, updatedAt: now,
    questions: [
      { id: crypto.randomUUID(), sessionId, questionId: questionId1, snapshot: { type: QuestionType.MULTIPLE_CHOICE, statement: 'Pending', options: [{ id: optionA, text: 'A', orderIndex: 0 }, { id: optionB, text: 'B', orderIndex: 1 }] }, snapshotVersion: 1, position: 0, status: QuizQuestionStatus.PENDING, answeredAt: null, skippedAt: null, attempt: null },
      { id: crypto.randomUUID(), sessionId, questionId: questionId2, snapshot: { type: QuestionType.MULTIPLE_CHOICE, statement: 'Skipped', options: [{ id: optionA, text: 'A', orderIndex: 0 }, { id: optionB, text: 'B', orderIndex: 1 }] }, snapshotVersion: 1, position: 1, status: QuizQuestionStatus.SKIPPED, answeredAt: null, skippedAt: now, attempt: null },
      { id: crypto.randomUUID(), sessionId, questionId: questionId3, snapshot: { type: QuestionType.MULTIPLE_CHOICE, statement: 'Answered', explanation: 'After answer', expectedAnswer: null, options: [{ id: optionA, text: 'A', orderIndex: 0, isCorrect: true }, { id: optionB, text: 'B', orderIndex: 1, isCorrect: false }] }, snapshotVersion: 1, position: 2, status: QuizQuestionStatus.ANSWERED, answeredAt: now, skippedAt: null, attempt: { id: crypto.randomUUID(), questionId: questionId3, isCorrect: true, selectedOptionId: optionA, selectedOptionTextSnapshot: 'A', discursiveAssessment: null, timeSpentSeconds: 10, clientCreatedAt: now } }
    ]
  };
}
function correctionPackage(session: QuizSessionDetail) {
  return {
    sessionId: session.id,
    questions: session.questions.map(question => ({
      sessionQuestionId: question.id, questionId: question.questionId, snapshotVersion: question.snapshotVersion,
      snapshot: {
        type: question.snapshot.type, statement: question.snapshot.statement,
        explanation: 'Review explanation', expectedAnswer: question.snapshot.type === QuestionType.DISCURSIVE ? 'Expected response' : null,
        options: question.snapshot.options.map((option, index) => ({ ...option, isCorrect: index === 0 }))
      }
    }))
  };
}
afterEach(async () => {
  const opened = databases.splice(0);
  for (const database of opened) database.close();
  for (const name of opened.map(database => database.name)) await Dexie.delete(name);
});

describe('Sessão offline e pacotes de correção', () => {
  it('persiste o pacote separadamente, corrige offline e recupera sessão e resposta após reload', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID(); const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const quiz = makeQuiz(userId, sessionId);

    await persistServerQuizSessionForActiveAccount(userId, quiz, database);
    await persistOfflineCorrectionPackageForActiveAccount(userId, correctionPackage(quiz), database);
    assert.equal(await database.quizSessionQuestions.where('[userId+sessionId]').equals([userId, sessionId]).count(), 3);
    assert.equal(await database.quizCorrectionPackages.where('[userId+sessionId]').equals([userId, sessionId]).count(), 3);
    const rawPending = await database.quizSessionQuestions.get([userId, quiz.questions[0].id]);
    assert.equal('isCorrect' in rawPending!.snapshot.options[0], false, 'o gabarito fica fora do registro do manifesto');

    const saved = await recordOfflineAnswer(userId, sessionId, quiz.questions[0].id, {
      type: QuestionType.MULTIPLE_CHOICE, selectedOptionId: quiz.questions[0].snapshot.options[0].id, timeSpentSeconds: 4
    }, database);
    assert.equal(saved, true);
    const operation = await database.outbox.where('[userId+sessionId+createdAt]').between([userId, sessionId, Dexie.minKey], [userId, sessionId, Dexie.maxKey]).first();
    assert.equal(operation?.operation, 'ANSWER_QUESTION');
    assert.equal('isCorrect' in (operation as any).answer, false, 'o resultado provisório não é enviado ao servidor');
    await persistServerQuizSessionForActiveAccount(userId, quiz, database);
    assert.equal((await database.quizSessionQuestions.get([userId, quiz.questions[0].id]))?.status, QuizQuestionStatus.ANSWERED,
      'um refresh do manifesto não descarta operação offline ainda pendente');
    const opId = createOperationId();
    await enqueueForActiveAccount({ id: opId, idempotencyKey: opId, operation: 'COMPLETE_SESSION', sessionId }, database);
    assert.equal((await database.outbox.get([userId, opId]))?.status, 'PENDING_SYNC');

    database.close();
    const reopened = new BokkenDatabase(database.name);
    databases.push(reopened);
    await reopened.open();
    const cached = await getLocalQuizSessionForActiveAccount(userId, sessionId, reopened);
    assert.ok(cached);
    assert.deepEqual(cached?.questions.map(question => question.position), [0, 1, 2]);
    assert.equal(cached?.questions[0].status, QuizQuestionStatus.ANSWERED);
    assert.equal(cached?.questions[0].snapshot.options[0].isCorrect, true);
    assert.equal(cached?.questions[0].attempt?.isCorrect, true);
    assert.equal(cached?.questions[1].status, QuizQuestionStatus.SKIPPED);
    assert.equal(cached?.questions[1].snapshot.options[0].isCorrect, true);
    assert.equal(cached?.questions[2].snapshot.options[0].isCorrect, true);
    assert.equal(cached?.questions[2].attempt?.isCorrect, true);
  });

  it('discursiva mostra resposta esperada e justificativa do pacote, e exige pacote compatível', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID(); const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const quiz = makeQuiz(userId, sessionId);
    const discursive: QuizSessionDetail = { ...quiz, questions: [{ ...quiz.questions[0], snapshot: {
      type: QuestionType.DISCURSIVE, statement: 'Explain', options: []
    } }] };
    await persistServerQuizSessionForActiveAccount(userId, discursive, database);
    await assert.rejects(recordOfflineAnswer(userId, sessionId, discursive.questions[0].id, { type: QuestionType.DISCURSIVE, assessment: DiscursiveAssessment.CORRECT, timeSpentSeconds: 2 }, database), /ausente ou incompatível/);
    await assert.rejects(persistOfflineCorrectionPackageForActiveAccount(userId, {
      ...correctionPackage(discursive), questions: [{ ...correctionPackage(discursive).questions[0], snapshotVersion: 999 }]
    }, database), /incompatível/);
    await persistOfflineCorrectionPackageForActiveAccount(userId, correctionPackage(discursive), database);
    const restored = await getLocalQuizSessionForActiveAccount(userId, sessionId, database);
    assert.equal(restored?.questions[0].snapshot.expectedAnswer, 'Expected response');
    assert.equal(restored?.questions[0].snapshot.explanation, 'Review explanation');
    await recordOfflineAnswer(userId, sessionId, discursive.questions[0].id, { type: QuestionType.DISCURSIVE, assessment: DiscursiveAssessment.CORRECT, timeSpentSeconds: 2 }, database);
  });

  it('não permite usar pacote ou sessão local ao trocar de conta', async () => {
    const database = makeDatabase(); const userA = crypto.randomUUID(); const userB = crypto.randomUUID(); const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userA));
    const quiz = makeQuiz(userA, sessionId);
    await persistServerQuizSessionForActiveAccount(userA, quiz, database);
    await persistOfflineCorrectionPackageForActiveAccount(userA, correctionPackage(quiz), database);
    await database.session.put(localSession(userB));
    await assert.rejects(getLocalQuizSessionForActiveAccount(userA, sessionId, database), ActiveAccountChangedError);
    await assert.rejects(recordOfflineAnswer(userA, sessionId, quiz.questions[0].id, { type: QuestionType.MULTIPLE_CHOICE, selectedOptionId: quiz.questions[0].snapshot.options[0].id, timeSpentSeconds: 1 }, database), ActiveAccountChangedError);
    assert.equal(await database.quizCorrectionPackages.get([userB, quiz.questions[0].id]), undefined);
    assert.equal((await database.quizCorrectionPackages.get([userA, quiz.questions[0].id]))?.userId, userA, 'pacote permanece isolado e preservado para a conta original');
  });

  it('trata correção local alterada como provisória e nunca inclui o gabarito na operação enviada', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID(); const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const quiz = makeQuiz(userId, sessionId);
    await persistServerQuizSessionForActiveAccount(userId, quiz, database);
    await persistOfflineCorrectionPackageForActiveAccount(userId, correctionPackage(quiz), database);
    const packageRow = await database.quizCorrectionPackages.get([userId, quiz.questions[0].id]);
    packageRow!.snapshot.options[0].isCorrect = false;
    packageRow!.snapshot.options[1].isCorrect = true;
    await database.quizCorrectionPackages.put(packageRow!);
    await recordOfflineAnswer(userId, sessionId, quiz.questions[0].id, {
      type: QuestionType.MULTIPLE_CHOICE, selectedOptionId: quiz.questions[0].snapshot.options[0].id, timeSpentSeconds: 1
    }, database);
    const local = await getLocalQuizSessionForActiveAccount(userId, sessionId, database);
    assert.equal(local?.questions[0].attempt?.isCorrect, false, 'o feedback local pode ser alterado e não é autoridade');
    const operation = await database.outbox.where('[userId+sessionId+createdAt]').between([userId, sessionId, Dexie.minKey], [userId, sessionId, Dexie.maxKey]).first();
    assert.deepEqual(Object.keys((operation as any).answer).sort(), ['selectedOptionId', 'timeSpentSeconds', 'type']);
    await transitionForActiveAccount(operation!.id, 'PENDING_SYNC', 'PROCESSING', {}, database);
    await transitionForActiveAccount(operation!.id, 'PROCESSING', 'SYNCED', {}, database);
    assert.equal((await getLocalQuizSessionForActiveAccount(userId, sessionId, database))?.isProvisional, true,
      'a confirmação do push sem reconciliação não transforma o feedback local em oficial');
    const serverSnapshot = correctionPackage(quiz).questions[0].snapshot;
    const canonical: QuizSessionDetail = { ...quiz, totalCorrect: 1, questions: quiz.questions.map((item, index) => index !== 0 ? item : ({
      ...item, status: QuizQuestionStatus.ANSWERED, answeredAt: new Date().toISOString(), snapshot: serverSnapshot,
      attempt: { id: crypto.randomUUID(), questionId: item.questionId, isCorrect: true, selectedOptionId: item.snapshot.options[0].id,
        selectedOptionTextSnapshot: item.snapshot.options[0].text, discursiveAssessment: null, timeSpentSeconds: 1, clientCreatedAt: new Date().toISOString() }
    })) };
    await persistServerQuizSessionForActiveAccount(userId, canonical, database);
    const reconciled = await getLocalQuizSessionForActiveAccount(userId, sessionId, database);
    assert.equal(reconciled?.questions[0].attempt?.isCorrect, true, 'o estado oficial substitui a avaliação local alterada');
    assert.equal(reconciled?.isProvisional, false);
  });

  it('persiste pulos e conclusão offline em ordem e restaura a sessão ainda não sincronizada', async () => {
    const database = makeDatabase(); const userId = crypto.randomUUID(); const sessionId = crypto.randomUUID();
    await database.session.put(localSession(userId));
    const quiz = makeQuiz(userId, sessionId);
    const allPending: QuizSessionDetail = { ...quiz, questions: quiz.questions.map(item => ({
      ...item, status: QuizQuestionStatus.PENDING, answeredAt: null, skippedAt: null, attempt: null,
      snapshot: { type: QuestionType.MULTIPLE_CHOICE, statement: item.snapshot.statement, options: item.snapshot.options.map(({ id, text, orderIndex }) => ({ id, text, orderIndex })) }
    })) };
    await persistServerQuizSessionForActiveAccount(userId, allPending, database);
    await persistOfflineCorrectionPackageForActiveAccount(userId, correctionPackage(allPending), database);
    await recordOfflineSkip(userId, sessionId, allPending.questions[0].id, database);
    await recordOfflineSkip(userId, sessionId, allPending.questions[1].id, database);
    await recordOfflineAnswer(userId, sessionId, allPending.questions[2].id, {
      type: QuestionType.MULTIPLE_CHOICE, selectedOptionId: allPending.questions[2].snapshot.options[0].id, timeSpentSeconds: 2
    }, database);
    await completeOfflineSession(userId, sessionId, database);
    const pending = await database.outbox.where('[userId+sessionId+createdAt]').between([userId, sessionId, Dexie.minKey], [userId, sessionId, Dexie.maxKey]).toArray();
    assert.deepEqual(pending.map(item => item.operation), ['SKIP_QUESTION', 'SKIP_QUESTION', 'ANSWER_QUESTION', 'COMPLETE_SESSION']);
    assert.deepEqual(pending.map(item => item.queueOrder), [1, 2, 3, 4]);
    database.close();
    const reopened = new BokkenDatabase(database.name); databases.push(reopened); await reopened.open();
    const restored = await getLocalQuizSessionForActiveAccount(userId, sessionId, reopened);
    assert.ok(restored?.finishedAt);
    assert.equal(restored?.isProvisional, true);
    assert.deepEqual(restored?.questions.map(item => item.status), [QuizQuestionStatus.SKIPPED, QuizQuestionStatus.SKIPPED, QuizQuestionStatus.ANSWERED]);
  });

  it('não persiste nem recupera o manifesto sob outra conta', async () => {
    const database = makeDatabase(); const userA = crypto.randomUUID(); const userB = crypto.randomUUID();
    const sessionId = crypto.randomUUID(); await database.session.put(localSession(userA));
    await persistServerQuizSessionForActiveAccount(userA, makeQuiz(userA, sessionId), database);
    await database.session.put(localSession(userB));
    await assert.rejects(persistServerQuizSessionForActiveAccount(userA, makeQuiz(userA, sessionId), database), ActiveAccountChangedError);
    await assert.rejects(getLocalQuizSessionForActiveAccount(userA, sessionId, database), ActiveAccountChangedError);
    assert.equal(await database.quizSessions.get([userB, sessionId]), undefined);
  });
});
