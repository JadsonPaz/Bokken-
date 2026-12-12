import { scheduleSrsReview, type SrsProgressState, createFocusSchema, createSubjectSchema, createQuestionSchema, createQuizSessionSchema,
  questionSnapshotSchema, QuizQuestionStatus, QuestionType, type QuestionSnapshot } from '@bokken/shared';
import { db } from './index.js';
import { getLocalFocus, getLocalSubject } from './contentQueries.js';
import { persistServerQuizSessionForActiveAccount } from './quizSessions.js';
import { ActiveAccountChangedError } from './contentSync.js';

type Kind = 'foci' | 'subjects' | 'questions';
export interface Correction { userId: string; id: string; updatedAt: string; revisionId?: string; snapshot: QuestionSnapshot }
export interface Manifest { mode: string; startedAt: string; items: { id: string; questionId: string; version: string; revisionId?: string; optionIds: string[] }[] }
export interface PendingChange {
  seq?: number;
  conflict?: { message: string; current?: { name?: string; statement?: string; updatedAt: string } };
  userId: string;
  key: string;
  kind: Kind | 'quiz';
  id: string;
  action: 'create' | 'update' | 'delete';
  base: string | null;
  localVersion: string;
  data: unknown;
  options: string[];
}

export function notifyWrite() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('bokken-local-write'));
}

async function activeUser(token: string) {
  const session = await db.session.get('active_session');
  if (!session || session.token !== token) throw new ActiveAccountChangedError();
  return session.userId;
}

async function save(kind: Kind, token: string, input: unknown, existingId?: string) {
  const id = existingId ?? crypto.randomUUID();
  const owner = await db.transaction('rw', [db.session, db.changes, db.foci, db.subjects, db.questions, db.corrections], async () => {
    const userId = await activeUser(token);
    const key: [string,string] = [userId,id];
    const old = await db[kind].get(key);
    if (existingId && (!old || old.deletedAt)) throw Error('Registro indisponível.');
    const now = Date.now();
    const updatedAt = new Date(Math.max(now, old ? Date.parse(old.updatedAt) + 1 : 0)).toISOString();
    const row = { id, userId, updatedAt, createdAt: old?.createdAt ?? updatedAt, deletedAt: null, cachedAt: now };
    const change: PendingChange = { userId, key: crypto.randomUUID(), kind, id, options: [],
      action: input === null ? 'delete' : old ? 'update' : 'create', base: old?.updatedAt ?? null, localVersion: updatedAt, data: input };
    if (input !== null && typeof input !== 'object') throw Error('Conteúdo inválido.');
    const fields = input as Record<string, unknown>;
    if (input === null) {
      await db[kind].delete(key);
      const subjects = kind === 'foci' ? await db.subjects.where('[userId+focusId]').equals(key).primaryKeys() : [];
      if (kind === 'subjects') subjects.push(key);
      await db.subjects.bulkDelete(subjects);
      const questions = kind === 'questions' ? [key] : await db.questions.where('[userId+subjectId]').anyOf(subjects).primaryKeys();
      await db.questions.bulkDelete(questions);
      await db.corrections.bulkDelete(questions);
    } else if (kind === 'foci') {
      const data = createFocusSchema.parse({ ...old, ...fields });
      await db.foci.put({ ...row, name: data.name.trim(), description: data.description ?? null, color: data.color ?? '#1e3a8a' });
    } else if (kind === 'subjects') {
      const data = createSubjectSchema.parse({ ...old, ...fields });
      if (!await db.foci.get([userId,data.focusId])) throw Error('Foco indisponível.');
      await db.subjects.put({ ...row, focusId: data.focusId, name: data.name.trim(), description: data.description ?? null });
    } else {
      const previous = await db.corrections.get(key);
      if (old && previous?.updatedAt !== old.updatedAt) throw Error('Sincronize o gabarito antes de editar esta pergunta.');
      const data = createQuestionSchema.parse({ ...fields, options: fields.type === QuestionType.MULTIPLE_CHOICE
        ? fields.options ?? previous?.snapshot.options : undefined });
      if (!await db.subjects.get([userId,data.subjectId])) throw Error('Matéria indisponível.');
      const options = (data.options ?? []).map((o, orderIndex) => ({ ...o, orderIndex, id: crypto.randomUUID() }));
      const snapshot = questionSnapshotSchema.parse({ type: data.type, statement: data.statement,
        explanation: data.explanation ?? null, expectedAnswer: data.expectedAnswer ?? null, options });
      change.options = options.map(o => o.id);
      change.data = { ...data, explanation: snapshot.explanation, options: options.length ? options : undefined };
      await db.corrections.put({ ...row, snapshot });
      await db.questions.put({ ...row, subjectId: data.subjectId, type: data.type, statement: data.statement,
        options: options.map(({ id, text, orderIndex }) => ({ id, text, orderIndex })) });
    }
    if (new Blob([JSON.stringify(change)]).size > 100000) throw Error('Pergunta muito grande para sincronizar. Reduza o texto.');
    await db.changes.add(change);
    return userId;
  });
  notifyWrite();
  return { owner, id };
}

export async function createFocus(data: unknown, token: string, existing?: string) {
  const { owner, id } = await save('foci', token, data, existing);
  return (await getLocalFocus(owner,id))!;
}
export async function createSubject(data: unknown, token: string, existing?: string) {
  const { owner, id } = await save('subjects', token, data, existing);
  return (await getLocalSubject(owner,id))!;
}
export const createQuestion = (data: unknown, token: string) => save('questions',token,data);
export const updateFocus = (id: string, data: unknown, token: string) => createFocus(data,token,id);
export const updateSubject = (id: string, data: unknown, token: string) => createSubject(data,token,id);
export const updateQuestion = (id: string, data: unknown, token: string) => save('questions',token,data,id);
export const deleteFocus = (id: string, token: string) => save('foci',token,null,id);
export const deleteSubject = (id: string, token: string) => save('subjects',token,null,id);
export const deleteQuestion = (id: string, token: string) => save('questions',token,null,id);

export async function createQuiz(input: unknown, token: string) {
  const parsed = createQuizSessionSchema.safeParse(input);
  if (!parsed.success) throw Error('Confira os filtros e a quantidade de perguntas.');
  const { mode, types, limit, focusId, focusIds, subjectId } = parsed.data;
  const id = crypto.randomUUID();
  await db.transaction('rw', [db.session, db.changes, db.subjects, db.questions, db.corrections,
    db.practice, db.quizSessions, db.quizSessionQuestions, db.quizCorrectionPackages, db.outbox], async () => {
    const userId = await activeUser(token);
    const subjects = await db.subjects.where('userId').equals(userId).toArray();
    const allowed = new Set(subjects.filter(s => !s.deletedAt && (!subjectId || subjectId === s.id)
      && (!focusId || focusId === s.focusId) && (!focusIds || focusIds.includes(s.focusId))).map(s => s.id));
    const candidates = await db.questions.where('userId').equals(userId)
      .filter(q => !q.deletedAt && allowed.has(q.subjectId) && types.includes(q.type)).toArray();
    const keys = await db.corrections.bulkGet(candidates.map(q => [userId,q.id]));
    const ready = keys.filter((k,i): k is Correction => !!k && k.updatedAt === candidates[i].updatedAt);
    if (!ready.length) throw Error(candidates.length ? 'Aguarde a sincronização dos gabaritos.' : 'Nenhuma pergunta disponível para os filtros selecionados.');
    for (let i = ready.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ready[i], ready[j]] = [ready[j], ready[i]];
    }
    // Preserve random order within each group: overdue, unseen, then future reviews.
    const attempts = new Map((await db.practice.where('userId').equals(userId).toArray()).map(a => [a.id, a]));
    const pending = await db.outbox.where('userId').equals(userId).filter(e => e.operation === 'ANSWER_QUESTION' && !attempts.has(e.id)).toArray();
    for (const op of pending) {
      if (op.operation !== 'ANSWER_QUESTION') continue;
      const item = await db.quizSessionQuestions.get([userId, op.sessionQuestionId]);
      if (item?.attempt) attempts.set(op.id, { ...item.attempt, userId, id: op.id });
    }
    const progress = new Map<string, SrsProgressState>();
    for (const attempt of [...attempts.values()].sort((a,b) => a.clientCreatedAt.localeCompare(b.clientCreatedAt))) {
      progress.set(attempt.questionId, scheduleSrsReview(progress.get(attempt.questionId) ?? null,
        attempt.isCorrect ? 'GOOD' : 'AGAIN', new Date(attempt.clientCreatedAt)));
    }
    const startedAt = new Date().toISOString();
    const priority = (row: Correction) => {
      const due = progress.get(row.id)?.nextReviewAt;
      if (!due) return 1;
      return due <= startedAt ? 0 : 2;
    };
    ready.sort((a,b) => priority(a) - priority(b));
    const chosen = ready.slice(0,limit ?? ready.length);
    const questions = chosen.map((q, position) => ({ id: crypto.randomUUID(), sessionId: id, position,
      questionId: q.id, snapshotVersion: 1, snapshot: q.snapshot, status: QuizQuestionStatus.PENDING }));
    await persistServerQuizSessionForActiveAccount(userId, { id, userId, mode, totalQuestions: questions.length,
      totalCorrect: 0, totalIncorrect: 0, durationSeconds: 0, startedAt, createdAt: startedAt, updatedAt: startedAt, questions });
    const data: Manifest = {
      mode, startedAt,
      items: questions.map((q, i) => ({
        id: q.id,
        questionId: q.questionId,
        version: chosen[i].updatedAt,
        revisionId: chosen[i].revisionId,
        optionIds: chosen[i].snapshot.options.map(o => o.id)
      }))
    };
    if (new Blob([JSON.stringify(data)]).size > 4000000) throw Error('Escolha menos perguntas para esta sessão.');
    await db.changes.add({ userId, key: crypto.randomUUID(), kind: 'quiz', action: 'create', base: null, localVersion: startedAt, id, options: [], data });
  });
  notifyWrite();
  return { id };
}

// Rebind dependent operations to the server timestamp in the same commit as the acknowledgement.
export async function acknowledge(change: PendingChange, version: string, revisionId?: string) {
  const { userId, id, kind, localVersion } = change;
  await db.transaction('rw', [db.changes, db.foci, db.subjects, db.questions, db.corrections], async () => {
    if (!await db.changes.get(change.seq!)) return;
    await db.changes.delete(change.seq!);
    if (kind === 'quiz') return;
    const key: [string,string] = [userId,id];
    const table = db[kind];
    if ((await table.get(key))?.updatedAt === localVersion) {
      await table.update(key, { updatedAt: version });
      if (kind === 'questions') await db.corrections.update(key, { updatedAt: version, revisionId });
    }
    await db.changes.where('userId').equals(userId).modify(next => {
      if (next.kind === kind && next.id === id && next.base === localVersion) next.base = version;
      if (kind === 'questions' && next.kind === 'quiz') {
        for (const item of (next.data as Manifest).items) {
          if (item.questionId === id && item.version === localVersion) {
            item.version = version;
            item.revisionId = revisionId;
          }
        }
      }
    });
  });
}
