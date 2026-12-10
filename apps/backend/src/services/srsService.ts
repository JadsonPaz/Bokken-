import { createHash } from 'node:crypto';
import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import { SRS_CONFIG, srsCardStatus, isSrsMastered, scheduleSrsReview, SrsProgressState, SrsReviewSubmission } from '@bokken/shared';
import { prisma } from '../db/prisma.js';
import { AppError } from '../utils/errors.js';

const FUTURE_CLOCK_TOLERANCE_MS = 5 * 60 * 1000;
export type SubmitSrsReview = SrsReviewSubmission;

type SrsProgressRow = {
  repetitions: number; consecutiveCorrect: number; totalAttempts: number;
  totalCorrect: number; totalIncorrect: number; priorityScore: number;
  lastAttemptAt: Date | null; nextReviewAt: Date | null;
};

function toState(row: SrsProgressRow): SrsProgressState {
  return {
    repetitions: row.repetitions,
    consecutiveCorrect: row.consecutiveCorrect,
    totalAttempts: row.totalAttempts,
    totalCorrect: row.totalCorrect,
    totalIncorrect: row.totalIncorrect,
    priorityScore: row.priorityScore,
    lastAttemptAt: row.lastAttemptAt?.toISOString() ?? null,
    nextReviewAt: row.nextReviewAt?.toISOString() ?? null
  };
}

function canonicalHash(input: SubmitSrsReview): string {
  return createHash('sha256').update(JSON.stringify({
    eventId: input.eventId,
    questionId: input.questionId,
    revisionId: input.revisionId,
    rating: input.rating,
    reviewedAt: new Date(input.reviewedAt).toISOString()
  })).digest('hex');
}

function mapProgress(row: { id: string; questionId: string; revisionId: string; updatedAt: Date } & SrsProgressRow) {
  return { id: row.id, questionId: row.questionId, revisionId: row.revisionId, ...toState(row), updatedAt: row.updatedAt.toISOString(), mastered: isSrsMastered(row) };
}

function mapEvent(event: { id: string; questionId: string; revisionId: string; rating: string; reviewedAt: Date; receivedAt: Date; sequence: number }) {
  return { id: event.id, questionId: event.questionId, revisionId: event.revisionId, rating: event.rating, reviewedAt: event.reviewedAt.toISOString(), receivedAt: event.receivedAt.toISOString(), sequence: event.sequence };
}

export class SrsService {
  constructor(private readonly db: PrismaClient = prisma) {}

  async submitReview(userId: string, input: SubmitSrsReview) {
    const reviewedAt = new Date(input.reviewedAt);
    if (reviewedAt.getTime() > Date.now() + FUTURE_CLOCK_TOLERANCE_MS) {
      throw new AppError('O horário informado está muito à frente do horário do servidor.', 400);
    }
    const payloadHash = canonicalHash(input);

    try {
      return await this.db.$transaction(async tx => {
        // Fixed acquisition order: idempotency scope, then the user+revision aggregate.
        // Hash collisions only serialize unrelated work; PostgreSQL uniqueness remains authoritative.
        await tx.$queryRaw`WITH held AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(hashtextextended(${`srs-idem:${userId}:${input.eventId}`}, 0))
        ) SELECT 1 FROM held`;
        await tx.$queryRaw`WITH held AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(hashtextextended(${`srs-progress:${userId}:${input.revisionId}`}, 0))
        ) SELECT 1 FROM held`;

        const priorEvent = await tx.srsReviewEvent.findFirst({ where: { userId, idempotencyKey: input.eventId } });
        if (priorEvent) {
          if (priorEvent.payloadHash !== payloadHash) throw new AppError('A chave de idempotência já foi usada com outro conteúdo.', 409);
          return { event: mapEvent(priorEvent), progress: priorEvent.result };
        }

        // Lock parents before the question, consistently, so a concurrent soft-delete
        // either commits first (and is rejected) or waits for this accepted review.
        const ownerFocus = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
          SELECT f.id, f."deletedAt" FROM foci f
          WHERE f."userId" = ${userId}::uuid
            AND f.id = (
              SELECT s."focusId" FROM subjects s
              JOIN questions q ON q."subjectId" = s.id
              WHERE q.id = ${input.questionId}::uuid
            )
          FOR SHARE
        `;
        if (ownerFocus.length === 0) throw new AppError('Pergunta não encontrada ou não pertence ao usuário.', 404);
        const ownerSubject = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
          SELECT id, "deletedAt" FROM subjects WHERE id = (SELECT "subjectId" FROM questions WHERE id = ${input.questionId}::uuid)
            AND "focusId" = ${ownerFocus[0]!.id}::uuid FOR SHARE
        `;
        if (ownerSubject.length === 0) throw new AppError('Pergunta não encontrada ou não pertence ao usuário.', 404);
        const question = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
          SELECT id, "deletedAt" FROM questions WHERE id = ${input.questionId}::uuid FOR SHARE
        `;
        if (question.length === 0) throw new AppError('Pergunta não encontrada ou não pertence ao usuário.', 404);
        const deletionTimes = [ownerFocus[0]!.deletedAt, ownerSubject[0]!.deletedAt, question[0]!.deletedAt].filter((value): value is Date => value !== null);
        if (deletionTimes.some(deletedAt => reviewedAt > deletedAt)) {
          throw new AppError('Não é possível registrar uma revisão realizada após a exclusão do conteúdo.', 404);
        }
        const revision = await tx.questionRevision.findFirst({ where: { id: input.revisionId, questionId: input.questionId } });
        if (!revision) throw new AppError('Versão da pergunta inexistente ou incompatível.', 409);

        const existing = await tx.questionSRSProgress.findUnique({ where: { userId_revisionId: { userId, revisionId: input.revisionId } } });
        const receivedAt = new Date();
        // Offline review timestamps are retained for audit; official processing order and schedule
        // use server receipt time so delayed/out-of-order devices cannot rewind the aggregate.
        const result = scheduleSrsReview(existing ? toState(existing) : null, input.rating, receivedAt);
        const sequence = await tx.srsReviewEvent.count({ where: { userId, revisionId: input.revisionId } }) + 1;
        const progressData = {
          repetitions: result.repetitions,
          consecutiveCorrect: result.consecutiveCorrect,
          totalAttempts: result.totalAttempts,
          totalCorrect: result.totalCorrect,
          totalIncorrect: result.totalIncorrect,
          priorityScore: result.priorityScore,
          lastAttemptAt: receivedAt,
          nextReviewAt: result.nextReviewAt ? new Date(result.nextReviewAt) : null,
          updatedAt: receivedAt
        };
        const progress = existing
          ? await tx.questionSRSProgress.update({ where: { id: existing.id }, data: progressData })
          : await tx.questionSRSProgress.create({ data: { userId, questionId: input.questionId, revisionId: input.revisionId, ...progressData } });
        const event = await tx.srsReviewEvent.create({ data: {
          id: input.eventId,
          userId,
          questionId: input.questionId,
          revisionId: input.revisionId,
          rating: input.rating,
          reviewedAt,
          receivedAt,
          idempotencyKey: input.eventId,
          payloadHash,
          sequence,
          result: mapProgress(progress) as Prisma.InputJsonValue
        } });
        return { event: mapEvent(event), progress: mapProgress(progress) };
      }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const existing = await this.db.srsReviewEvent.findFirst({ where: { userId, idempotencyKey: input.eventId } });
        if (existing?.payloadHash === payloadHash) return { event: mapEvent(existing), progress: existing.result };
        if (existing) throw new AppError('A chave de idempotência já foi usada com outro conteúdo.', 409);
        throw new AppError('O identificador do evento já foi utilizado.', 409);
      }
      throw error;
    }
  }

  async getSummary(userId: string, filters: { focusId?: string; subjectId?: string } = {}) {
    const questionFilter: Prisma.QuestionWhereInput = {
      deletedAt: null,
      subject: { deletedAt: null, ...(filters.subjectId ? { id: filters.subjectId } : {}), focus: { userId, deletedAt: null, ...(filters.focusId ? { id: filters.focusId } : {}) } }
    };
    const questions = await this.db.question.findMany({ where: questionFilter, select: { id: true, revisions: { orderBy: { revision: 'desc' }, take: 1, select: { id: true } } } });
    const currentRevisionIds = questions.flatMap(q => q.revisions.map(revision => revision.id));
    const now = Date.now();
    const progress = await this.db.questionSRSProgress.findMany({ where: { userId, revisionId: { in: currentRevisionIds } } });
    const seen = new Set(progress.map(row => row.revisionId));
    const overdue = progress.filter(row => srsCardStatus(toState(row), now) === 'OVERDUE').length;
    const due = progress.filter(row => srsCardStatus(toState(row), now) === 'PENDING').length;
    const newQuestions = currentRevisionIds.filter(id => !seen.has(id)).length;
    return { totalQuestions: currentRevisionIds.length, newQuestions, pendingQuestions: due, overdueQuestions: overdue, availableQuestions: newQuestions + due + overdue, masteredQuestions: progress.filter(isSrsMastered).length, reviewedVersions: progress.length };
  }

  async listCards(userId: string, status: 'NEW' | 'PENDING' | 'OVERDUE' | 'ALL', filters: { focusId?: string; subjectId?: string; page: number; limit: number }) {
    const questionWhere: Prisma.QuestionWhereInput = {
      deletedAt: null,
      subject: { deletedAt: null, ...(filters.subjectId ? { id: filters.subjectId } : {}), focus: { userId, deletedAt: null, ...(filters.focusId ? { id: filters.focusId } : {}) } }
    };
    const questions = await this.db.question.findMany({ where: questionWhere, select: {
      id: true, type: true, statement: true, subjectId: true,
      subject: { select: { name: true, focusId: true, focus: { select: { name: true } } } },
      revisions: { orderBy: { revision: 'desc' }, take: 1, select: { id: true, revision: true, contentHash: true, presentation: true } }
    }, orderBy: { updatedAt: 'desc' } });
    const revisionIds = questions.flatMap(q => q.revisions.map(revision => revision.id));
    const progressRows = await this.db.questionSRSProgress.findMany({ where: { userId, revisionId: { in: revisionIds } } });
    const byRevision = new Map(progressRows.map(row => [row.revisionId, row]));
    const now = Date.now();
    const cards = questions.flatMap(q => q.revisions.map(revision => {
      const progress = byRevision.get(revision.id);
      const cardStatus = srsCardStatus(progress ? toState(progress) : null, now);
      if (status !== 'ALL' && status !== cardStatus) return [];
      const presentation = revision.presentation as { type?: string; statement?: string; options: { text: string; orderIndex: number }[] };
      return [{ questionId: q.id, revisionId: revision.id, revision: revision.revision, contentHash: revision.contentHash, type: presentation.type ?? q.type, statement: presentation.statement ?? q.statement, options: presentation.options, subjectId: q.subjectId, subjectName: q.subject.name, focusId: q.subject.focusId, focusName: q.subject.focus.name, status: cardStatus, progress: progress ? mapProgress(progress) : null }];
    })).flat().sort((a, b) => (b.progress?.priorityScore ?? SRS_CONFIG.NEW_QUESTION_PRIORITY) - (a.progress?.priorityScore ?? SRS_CONFIG.NEW_QUESTION_PRIORITY) || a.questionId.localeCompare(b.questionId));
    const offset = (filters.page - 1) * filters.limit;
    return { items: cards.slice(offset, offset + filters.limit), page: filters.page, limit: filters.limit, total: cards.length, totalPages: Math.ceil(cards.length / filters.limit) };
  }

  async getProgress(userId: string, questionId: string, revisionId?: string) {
    const question = await this.db.question.findFirst({ where: { id: questionId, subject: { focus: { userId } } }, select: { id: true } });
    if (!question) throw new AppError('Pergunta não encontrada ou não pertence ao usuário.', 404);
    const revision = revisionId
      ? await this.db.questionRevision.findFirst({ where: { id: revisionId, questionId } })
      : await this.db.questionRevision.findFirst({ where: { questionId }, orderBy: { revision: 'desc' } });
    if (!revision) throw new AppError('Versão da pergunta não encontrada.', 404);
    const progress = await this.db.questionSRSProgress.findUnique({ where: { userId_revisionId: { userId, revisionId: revision.id } } });
    return { questionId, revisionId: revision.id, revision: revision.revision, progress: progress ? mapProgress(progress) : null };
  }

  async getHistory(userId: string, questionId: string, page: number, limit: number) {
    const question = await this.db.question.findFirst({ where: { id: questionId, subject: { focus: { userId } } }, select: { id: true } });
    if (!question) throw new AppError('Pergunta não encontrada ou não pertence ao usuário.', 404);
    const where = { userId, questionId };
    const [total, events] = await Promise.all([
      this.db.srsReviewEvent.count({ where }),
      this.db.srsReviewEvent.findMany({ where, include: { revision: { select: { revision: true, contentHash: true, presentation: true } } }, orderBy: [{ receivedAt: 'desc' }, { sequence: 'desc' }], skip: (page - 1) * limit, take: limit })
    ]);
    return { items: events.map(event => ({
      id: event.id,
      questionId: event.questionId,
      revisionId: event.revisionId,
      rating: event.rating,
      reviewedAt: event.reviewedAt.toISOString(),
      receivedAt: event.receivedAt.toISOString(),
      sequence: event.sequence,
      result: event.result,
      revision: { revision: event.revision.revision, contentHash: event.revision.contentHash.trim(), presentation: event.revision.presentation }
    })), page, limit, total, totalPages: Math.ceil(total / limit) };
  }

  async getCorrectionPackages(userId: string, items: { questionId: string; revisionId: string }[]) {
    const output: Array<{ userId: string; questionId: string; revisionId: string; revision: number; contentHash: string; presentation: Prisma.JsonValue; correction: Prisma.JsonValue; questionType: string }> = [];
    const revisions = await this.db.questionRevision.findMany({ where: {
      id: { in: items.map(item => item.revisionId) },
      question: { deletedAt: null, subject: { deletedAt: null, focus: { userId, deletedAt: null } } }
    } });
    const byId = new Map(revisions.map(revision => [revision.id, revision]));
    for (const item of items) {
      const revision = byId.get(item.revisionId);
      if (!revision || revision.questionId !== item.questionId) throw new AppError('Uma pergunta ou versão não está disponível para esta conta.', 404);
      output.push({ userId, questionId: item.questionId, revisionId: revision.id, revision: revision.revision, contentHash: revision.contentHash, presentation: revision.presentation, correction: revision.correction, questionType: (revision.presentation as { type: string }).type });
    }
    return { packages: output };
  }
}
