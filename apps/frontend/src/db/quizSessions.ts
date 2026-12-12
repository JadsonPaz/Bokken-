import Dexie from 'dexie';
import { DiscursiveAssessment, QuestionType, QuizQuestionStatus, questionSnapshotSchema, type QuizPromptSnapshot, type QuizSessionDetail, type QuestionSnapshot } from '@bokken/shared';
import { db, type BokkenDatabase } from './index.js';
import type { LocalQuestionSnapshot, LocalQuizSession, LocalQuizSessionQuestion, NewLocalOutboxOperation } from './types.js';
import { ActiveAccountChangedError } from './contentSync.js';
import type { OfflineQuizCorrectionPackage } from '@bokken/shared';
import { addOutboxOperationInActiveTransaction } from './outbox.js';

/** Persists a server-authoritative session manifest without changing content, cursor, or outbox. */
export async function persistServerQuizSessionForActiveAccount(
  userId: string,
  session: QuizSessionDetail,
  database: BokkenDatabase = db
): Promise<void> {
  await database.transaction('rw', database.session, database.quizSessions, database.quizSessionQuestions, database.quizCorrectionPackages, database.outbox, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId || session.userId !== userId) throw new ActiveAccountChangedError();

    const now = Date.now();
    const previousSession = await database.quizSessions.get([userId, session.id]);
    const pendingOperations = await database.outbox.where('[userId+sessionId+createdAt]')
      .between([userId, session.id, Dexie.minKey], [userId, session.id, Dexie.maxKey])
      .filter(item => item.status !== 'SYNCED').toArray();
    const unresolvedQuestions = new Set(pendingOperations.flatMap(item => item.operation === 'COMPLETE_SESSION' ? [] : [item.sessionQuestionId]));
    const hasPendingCompletion = pendingOperations.some(item => item.operation === 'COMPLETE_SESSION');
    const localSession: LocalQuizSession = {
      userId,
      id: session.id,
      mode: session.mode,
      totalQuestions: session.totalQuestions,
      totalCorrect: session.totalCorrect,
      totalIncorrect: session.totalIncorrect,
      durationSeconds: session.durationSeconds,
      startedAt: session.startedAt,
      finishedAt: session.finishedAt ?? (hasPendingCompletion ? previousSession?.finishedAt ?? null : null),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      state: session.finishedAt || hasPendingCompletion ? 'COMPLETED' : 'ACTIVE',
      isProvisional: pendingOperations.length > 0,
      cachedAt: now
    };
    const localQuestions: LocalQuizSessionQuestion[] = await Promise.all(session.questions.map(async question => {
      const previous = await database.quizSessionQuestions.get([userId, question.id]);
      if (previous && unresolvedQuestions.has(question.id)) return { ...previous, cachedAt: now };
      const snapshot = question.snapshot;
      if ((snapshot.type === QuestionType.MULTIPLE_CHOICE && snapshot.options.length > 0 && snapshot.options.every(option => typeof option.isCorrect === 'boolean'))
        || (snapshot.type === QuestionType.DISCURSIVE && typeof snapshot.expectedAnswer === 'string')) {
        await database.quizCorrectionPackages.put({
          userId, sessionId: session.id, sessionQuestionId: question.id, questionId: question.questionId,
          snapshotVersion: question.snapshotVersion, snapshot: snapshot as QuestionSnapshot, cachedAt: now
        });
      }
      return {
        userId,
        id: question.id,
        sessionId: session.id,
        questionId: question.questionId,
        position: question.position,
        status: question.status,
        snapshotVersion: question.snapshotVersion,
        snapshot: {
          type: snapshot.type,
          statement: snapshot.statement,
          options: snapshot.options.map(({ id, text, orderIndex }) => ({ id, text, orderIndex }))
        },
        answeredAt: question.answeredAt ?? null,
        skippedAt: question.skippedAt ?? null,
        attempt: question.attempt ?? null,
        cachedAt: now
      };
    }));

    await database.quizSessions.put(localSession);
    await database.quizSessionQuestions.bulkPut(localQuestions);
    if (unresolvedQuestions.size > 0) {
      const merged = await database.quizSessionQuestions.where('[userId+sessionId]').equals([userId, session.id]).toArray();
      await database.quizSessions.put({
        ...localSession,
        totalCorrect: merged.filter(item => item.attempt?.isCorrect === true).length,
        totalIncorrect: merged.filter(item => item.attempt && !item.attempt.isCorrect).length
      });
    }
  });
}

/** Stores answer keys only in the dedicated session package store and checks every manifest version. */
export async function persistOfflineCorrectionPackageForActiveAccount(
  userId: string,
  packageData: OfflineQuizCorrectionPackage,
  database: BokkenDatabase = db
): Promise<void> {
  await database.transaction('rw', database.session, database.quizSessions, database.quizSessionQuestions, database.quizCorrectionPackages, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId) throw new ActiveAccountChangedError();
    const session = await database.quizSessions.get([userId, packageData.sessionId]);
    if (!session) throw new Error('O manifesto da sessão precisa ser salvo antes do pacote de correção.');
    const manifest = await database.quizSessionQuestions.where('[userId+sessionId]').equals([userId, packageData.sessionId]).toArray();
    if (packageData.questions.length !== manifest.length || new Set(packageData.questions.map(item => item.sessionQuestionId)).size !== manifest.length) {
      throw new Error('Pacote de correção incompleto ou duplicado.');
    }
    const expected = new Map(manifest.map(item => [item.id, item]));
    const now = Date.now();
    for (const item of packageData.questions) {
      const entry = expected.get(item.sessionQuestionId);
      const parsed = questionSnapshotSchema.safeParse(item.snapshot);
      if (!entry || entry.questionId !== item.questionId || entry.snapshotVersion !== item.snapshotVersion || !parsed.success
        || !snapshotMatchesPrompt(parsed.data, entry.snapshot)) {
        throw new Error('Pacote de correção incompatível com a versão do manifesto.');
      }
      await database.quizCorrectionPackages.put({
        userId, sessionId: packageData.sessionId, sessionQuestionId: item.sessionQuestionId,
        questionId: item.questionId, snapshotVersion: item.snapshotVersion, snapshot: parsed.data, cachedAt: now
      });
    }
  });
}

/** Reconstructs only a manifest cached for the active account. No answer keys are synthesized. */
export async function getLocalQuizSessionForActiveAccount(
  userId: string,
  sessionId: string,
  database: BokkenDatabase = db
): Promise<(QuizSessionDetail & { isProvisional: boolean }) | null> {
  return database.transaction('r', database.session, database.quizSessions, database.quizSessionQuestions, database.quizCorrectionPackages, database.outbox, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId) throw new ActiveAccountChangedError();
    const local = await database.quizSessions.get([userId, sessionId]);
    if (!local) return null;
    const entries = await database.quizSessionQuestions
      .where('[userId+sessionId]')
      .equals([userId, sessionId])
      .sortBy('position');
    const corrections = new Map((await database.quizCorrectionPackages.where('[userId+sessionId]').equals([userId, sessionId]).toArray())
      .map(item => [item.sessionQuestionId, item]));
    const unresolved = await database.outbox.where('[userId+sessionId+createdAt]')
      .between([userId, sessionId, Dexie.minKey], [userId, sessionId, Dexie.maxKey])
      .filter(item => item.status !== 'SYNCED').count();

    return {
      id: local.id,
      userId,
      mode: local.mode,
      totalQuestions: local.totalQuestions,
      totalCorrect: local.totalCorrect ?? 0,
      totalIncorrect: local.totalIncorrect ?? 0,
      durationSeconds: local.durationSeconds ?? 0,
      startedAt: local.startedAt,
      finishedAt: local.finishedAt,
      createdAt: local.createdAt,
      updatedAt: local.updatedAt,
      isProvisional: !!local.isProvisional || unresolved > 0,
      questions: entries.map(entry => {
        const correction = corrections.get(entry.id);
        const parsed = correction ? questionSnapshotSchema.safeParse(correction.snapshot) : null;
        const correctionMatches = !!correction && correction.questionId === entry.questionId && correction.snapshotVersion === entry.snapshotVersion
          && !!parsed?.success && snapshotMatchesPrompt(parsed.data, entry.snapshot);
        return {
          id: entry.id,
          sessionId: entry.sessionId,
          questionId: entry.questionId,
          snapshot: (correctionMatches ? parsed!.data : {
            type: entry.snapshot.type,
            statement: entry.snapshot.statement,
            explanation: null,
            expectedAnswer: null,
            options: entry.snapshot.options.map(option => ({ ...option }))
          }) as QuizPromptSnapshot,
          snapshotVersion: entry.snapshotVersion,
          position: entry.position,
          status: entry.status,
          answeredAt: entry.answeredAt,
          skippedAt: entry.skippedAt,
          attempt: entry.attempt
        };
      })
    };
  });
}

export async function listLocalQuizSessionsForActiveAccount(userId: string, database: BokkenDatabase = db): Promise<LocalQuizSession[]> {
  return database.transaction('r', database.session, database.quizSessions, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId) throw new ActiveAccountChangedError();
    return database.quizSessions.where('userId').equals(userId).reverse().sortBy('cachedAt');
  });
}

/** Records provisional offline work atomically with its idempotent server operation. */
export async function recordOfflineAnswer(
  userId: string,
  sessionId: string,
  sessionQuestionId: string,
  answer: { type: QuestionType; selectedOptionId?: string; assessment?: DiscursiveAssessment; timeSpentSeconds: number },
  database: BokkenDatabase = db
): Promise<boolean> {
  return database.transaction('rw', database.session, database.quizSessions, database.quizSessionQuestions, database.quizCorrectionPackages, database.outbox, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId) throw new ActiveAccountChangedError();
    const key: [string, string] = [userId, sessionQuestionId];
    const entry = await database.quizSessionQuestions.get(key);
    const session = await database.quizSessions.get([userId, sessionId]);
    const correction = await database.quizCorrectionPackages.get(key);
    const parsedCorrection = correction ? questionSnapshotSchema.safeParse(correction.snapshot) : null;
    if (!entry || !session || session.state !== 'ACTIVE' || entry.sessionId !== sessionId || !correction || !parsedCorrection?.success
      || correction.questionId !== entry.questionId || correction.snapshotVersion !== entry.snapshotVersion
      || !snapshotMatchesPrompt(parsedCorrection.data, entry.snapshot)) {
      throw new Error('Pacote de correção ausente ou incompatível; conecte-se para preparar novamente esta sessão.');
    }
    if (entry.status !== QuizQuestionStatus.PENDING) return false;
    const correctionSnapshot = parsedCorrection.data;
    if (answer.type !== correctionSnapshot.type) throw new Error('Resposta incompatível com o snapshot da pergunta.');
    let isCorrect: boolean;
    let selectedOptionId: string | null = null;
    let selectedOptionTextSnapshot: string | null = null;
    let discursiveAssessment: DiscursiveAssessment | null = null;
    if (answer.type === QuestionType.MULTIPLE_CHOICE) {
      if (!answer.selectedOptionId) throw new Error('Selecione uma alternativa.');
      const option = correctionSnapshot.options.find(item => item.id === answer.selectedOptionId);
      if (!option) throw new Error('Alternativa não pertence ao pacote de correção.');
      isCorrect = option.isCorrect;
      selectedOptionId = option.id;
      selectedOptionTextSnapshot = option.text;
    } else {
      if (!answer.assessment || !correctionSnapshot.expectedAnswer?.trim()) throw new Error('Autoavaliação discursiva inválida.');
      isCorrect = answer.assessment === DiscursiveAssessment.CORRECT;
      discursiveAssessment = answer.assessment;
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const next = {
      ...entry,
      status: QuizQuestionStatus.ANSWERED,
      answeredAt: new Date(now).toISOString(),
      attempt: { id, questionId: entry.questionId, isCorrect, selectedOptionId, selectedOptionTextSnapshot, discursiveAssessment, timeSpentSeconds: answer.timeSpentSeconds, clientCreatedAt: new Date(now).toISOString() },
      cachedAt: now
    };
    const operation: NewLocalOutboxOperation = {
      id, idempotencyKey: id, operation: 'ANSWER_QUESTION', sessionId, sessionQuestionId,
      answer: answer.type === QuestionType.MULTIPLE_CHOICE
        ? { type: answer.type, selectedOptionId: answer.selectedOptionId!, timeSpentSeconds: answer.timeSpentSeconds }
        : { type: answer.type, assessment: answer.assessment!, timeSpentSeconds: answer.timeSpentSeconds }
    };
    await addOutboxOperationInActiveTransaction(userId, operation, database);
    await database.quizSessionQuestions.put(next);
    await updateLocalSummary(database, userId, sessionId);
    return true;
  });
}

export async function recordOfflineSkip(userId: string, sessionId: string, sessionQuestionId: string, database: BokkenDatabase = db): Promise<boolean> {
  return database.transaction('rw', database.session, database.quizSessions, database.quizSessionQuestions, database.outbox, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId) throw new ActiveAccountChangedError();
    const session = await database.quizSessions.get([userId, sessionId]);
    const entry = await database.quizSessionQuestions.get([userId, sessionQuestionId]);
    if (!session || session.state !== 'ACTIVE' || !entry || entry.sessionId !== sessionId) throw new Error('Pergunta não pertence a uma sessão ativa local.');
    if (entry.status !== QuizQuestionStatus.PENDING) return false;
    const id = crypto.randomUUID(); const now = Date.now();
    await addOutboxOperationInActiveTransaction(userId, { id, idempotencyKey: id, operation: 'SKIP_QUESTION', sessionId, sessionQuestionId }, database);
    await database.quizSessionQuestions.put({ ...entry, status: QuizQuestionStatus.SKIPPED, skippedAt: new Date(now).toISOString(), cachedAt: now });
    await updateLocalSummary(database, userId, sessionId);
    return true;
  });
}

export async function completeOfflineSession(userId: string, sessionId: string, database: BokkenDatabase = db): Promise<void> {
  await database.transaction('rw', database.session, database.quizSessions, database.quizSessionQuestions, database.outbox, async () => {
    const active = await database.session.get('active_session');
    if (!active || active.userId !== userId) throw new ActiveAccountChangedError();
    const local = await database.quizSessions.get([userId, sessionId]);
    if (!local) throw new Error('Sessão não encontrada.');
    const pending = await database.quizSessionQuestions.where('[userId+sessionId]').equals([userId, sessionId]).filter(item => item.status === QuizQuestionStatus.PENDING).count();
    if (pending) throw new Error('Responda ou pule todas as perguntas antes de concluir.');
    if (local.state === 'COMPLETED') return;
    const id = crypto.randomUUID(); const now = Date.now();
    await addOutboxOperationInActiveTransaction(userId, { id, idempotencyKey: id, operation: 'COMPLETE_SESSION', sessionId }, database);
    await database.quizSessions.put({ ...local, state: 'COMPLETED', finishedAt: new Date(now).toISOString(), durationSeconds: Math.max(0, Math.floor((now - Date.parse(local.startedAt)) / 1000)), isProvisional: true, cachedAt: now });
    await updateLocalSummary(database, userId, sessionId);
  });
}

async function updateLocalSummary(database: BokkenDatabase, userId: string, sessionId: string) {
  const session = await database.quizSessions.get([userId, sessionId]);
  if (!session) return;
  const questions = await database.quizSessionQuestions.where('[userId+sessionId]').equals([userId, sessionId]).toArray();
  await database.quizSessions.put({ ...session, totalCorrect: questions.filter(item => item.attempt?.isCorrect).length, totalIncorrect: questions.filter(item => item.attempt && !item.attempt.isCorrect).length, isProvisional: true, cachedAt: Date.now() });
}

function snapshotMatchesPrompt(snapshot: QuestionSnapshot, prompt: LocalQuestionSnapshot): boolean {
  return snapshot.type === prompt.type && snapshot.statement === prompt.statement
    && snapshot.options.length === prompt.options.length
    && snapshot.options.every((option, index) => option.id === prompt.options[index]?.id
      && option.text === prompt.options[index]?.text && option.orderIndex === prompt.options[index]?.orderIndex);
}
