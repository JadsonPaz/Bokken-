import { createHash } from 'node:crypto';
import { z } from 'zod';
import { QuizMode, questionSnapshotSchema } from '@bokken/shared';
import { prisma } from '../db/prisma.js';
import { Prisma } from '../generated/prisma/client.js';
import { AppError } from '../utils/errors.js';
import { PrismaFocusRepository } from '../repositories/focusRepository.js';
import { PrismaSubjectRepository } from '../repositories/subjectRepository.js';
import { PrismaQuestionRepository } from '../repositories/questionRepository.js';
import { FocusService } from './focusService.js';
import { SubjectService } from './subjectService.js';
import { QuestionService } from './questionService.js';
import { snapshotOf } from './quizService.js';

const uuid = z.string().uuid();
const changeSchema = z.object({
  key: uuid, id: uuid, kind: z.enum(['foci','subjects','questions','quiz']),
  action: z.enum(['create','update','delete']),
  base: z.string().datetime().nullable(),
  options: z.array(uuid).max(10).default([]),
  data: z.unknown()
});
const manifestSchema = z.object({
  mode: z.nativeEnum(QuizMode), startedAt: z.string().datetime(),
  items: z.array(z.object({ id: uuid, questionId: uuid, version: z.string().datetime(), revisionId: uuid.optional(), optionIds: z.array(uuid) })).min(1)
});
type Change = z.infer<typeof changeSchema>;
type Tx = Prisma.TransactionClient;

async function createSession(tx: Tx, userId: string, change: Change) {
  const { mode, startedAt, items } = manifestSchema.parse(change.data);
  if (change.action !== 'create' || Date.parse(startedAt) > Date.now() + 300000) throw new AppError('Sessão inválida.', 400);
  const questions = await tx.question.findMany({
    where: { id: { in: items.map(i => i.questionId) }, subject: { focus: { userId } } },
    include: { options: { where: { retiredAt: null }, orderBy: { orderIndex: 'asc' } } }
  });
  const byId = new Map(questions.map(q => [q.id, q]));
  if (questions.length !== items.length) throw new AppError('Perguntas indisponíveis.', 409);
  // A second device may have changed or removed the question since this quiz started.
  // Only use immutable server revisions and options that belong to this question.
  const historical = items.filter(i => byId.get(i.questionId)?.updatedAt.toISOString() !== i.version);
  const revisions = historical.length ? await tx.questionRevision.findMany({
    where: { id: { in: historical.flatMap(i => i.revisionId ?? []) }, questionId: { in: [...byId.keys()] } }
  }) : [];
  const oldOptions = historical.length ? await tx.questionOption.findMany({
    where: { id: { in: historical.flatMap(i => i.optionIds) }, questionId: { in: [...byId.keys()] } }
  }) : [];
  const options = new Map(oldOptions.map(o => [o.id, o]));
  const rows = items.map((entry, position) => {
    const q = byId.get(entry.questionId);
    if (!q) throw new AppError('Pergunta indisponível.', 409);
    let snapshot = snapshotOf(q);
    if (q.updatedAt.toISOString() !== entry.version) {
      const revision = revisions.find(r => r.id === entry.revisionId && r.questionId === q.id);
      if (!revision) throw new AppError('Versão da pergunta indisponível.', 409);
      const prompt = z.object({ type: z.string(), statement: z.string(), options: z.array(z.object({
        text: z.string(), orderIndex: z.number()
      })) }).parse(revision.presentation);
      const solution = z.object({ explanation: z.string().nullable(), expectedAnswer: z.string().nullable(),
        options: z.array(z.object({ isCorrect: z.boolean() })) }).parse(revision.correction);
      snapshot = questionSnapshotSchema.parse({
        ...prompt, ...solution, options: prompt.options.map((o, index) => {
          const option = options.get(entry.optionIds[index]);
          if (!option || option.questionId !== q.id || option.text !== o.text || option.orderIndex !== o.orderIndex ||
            option.isCorrect !== solution.options[index]?.isCorrect) throw new AppError('Gabarito incompatível.', 409);
          return { ...o, id: option.id, isCorrect: option.isCorrect };
        })
      });
    }
    return { id: entry.id, questionId: q.id, sessionId: change.id, position, createdAt: startedAt,
      snapshot: snapshot as unknown as Prisma.InputJsonValue };
  });
  await tx.quizSession.create({ data: { id: change.id, userId, startedAt, mode, totalQuestions: rows.length } });
  await tx.quizSessionQuestion.createMany({ data: rows });
  return startedAt;
}

async function apply(tx: Tx, userId: string, change: Change) {
  const { id, kind, action, data, base } = change;
  if (kind === 'quiz') return createSession(tx, userId, change);
  const focus = new FocusService(new PrismaFocusRepository(tx, change));
  const subject = new SubjectService(new PrismaSubjectRepository(tx, change));
  const question = new QuestionService(new PrismaQuestionRepository(tx, change));
  if (action === 'create') {
    if (kind === 'foci') return (await focus.createFocus(userId, data)).updatedAt;
    if (kind === 'subjects') return (await subject.createSubject(userId, data)).updatedAt;
    return (await question.createQuestion(userId, data)).updatedAt;
  }
  const current = kind === 'foci' ? await focus.getFocus(id, userId)
    : kind === 'subjects' ? await subject.getSubject(id, userId) : await question.getQuestion(id, userId);
  if (base !== current.updatedAt) throw new AppError('Conteúdo alterado em outro dispositivo.', 409, { current });
  if (action === 'delete') {
    if (kind === 'foci') await focus.deleteFocus(id, userId);
    if (kind === 'subjects') await subject.deleteSubject(id, userId);
    if (kind === 'questions') await question.deleteQuestion(id, userId);
    return current.updatedAt;
  }
  if (kind === 'foci') return (await focus.updateFocus(id, userId, data)).updatedAt;
  if (kind === 'subjects') return (await subject.updateSubject(id, userId, data)).updatedAt;
  return (await question.updateQuestion(id, userId, data)).updatedAt;
}

export async function syncChange(userId: string, input: unknown) {
  const change = changeSchema.parse(input);
  const hash = createHash('sha256').update(JSON.stringify(change)).digest('hex');
  const key = change.key;
  return prisma.$transaction(async tx => {
    const receipt = await tx.offlineReceipt.findUnique({ where: { userId_key: { userId, key } } });
    if (receipt) {
      if (receipt.hash !== hash) throw new AppError('Operação já usada com outro conteúdo.', 409);
      const [version, revisionId] = receipt.version.split('|');
      return { version, revisionId };
    }
    const version = await apply(tx, userId, change);
    const revision = change.kind === 'questions' && change.action !== 'delete'
      ? await tx.questionRevision.findFirst({ where: { questionId: change.id }, orderBy: { revision: 'desc' }, select: { id: true } })
      : null;
    await tx.offlineReceipt.create({ data: { userId, key, hash, version: revision ? version + '|' + revision.id : version } });
    return { version, revisionId: revision?.id };
  }, { isolationLevel: 'Serializable', timeout: 20000 });
}

export async function corrections(userId: string, input: unknown) {
  const ids = z.array(uuid).max(100).parse(input);
  const rows = await prisma.question.findMany({
    where: { id: { in: ids }, deletedAt: null, subject: { deletedAt: null, focus: { userId, deletedAt: null } } },
    include: { revisions: { orderBy: { revision: 'desc' }, take: 1, select: { id: true } },
      options: { where: { retiredAt: null }, orderBy: { orderIndex: 'asc' } } }
  });
  return rows.map(q => ({ id: q.id, revisionId: q.revisions[0]?.id, updatedAt: q.updatedAt, snapshot: snapshotOf(q) }));
}
