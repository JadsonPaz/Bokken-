import { inTransaction, type WriteClient } from '../db/transaction.js';
import { prisma } from '../db/prisma.js';
import { Subject as PrismaSubject, PrismaClient } from '../generated/prisma/client.js';
import { Subject, SubjectWithCount } from '@bokken/shared';
import { AppError } from '../utils/errors.js';
import { ContentSyncEntityType } from '../generated/prisma/client.js';
import { recordSubjectUpsert, recordTombstone } from '../services/contentSyncRecorder.js';

export interface CreateSubjectData {
  focusId: string;
  name: string;
  description?: string | null;
}

export interface UpdateSubjectData {
  name?: string;
  description?: string | null;
}

export interface ISubjectRepository {
  findAllByFocusId(focusId: string, userId: string): Promise<SubjectWithCount[]>;
  findById(id: string, userId: string): Promise<SubjectWithCount | null>;
  create(data: CreateSubjectData, userId: string): Promise<Subject>;
  update(id: string, userId: string, data: UpdateSubjectData): Promise<Subject | null>;
  softDelete(id: string, userId: string): Promise<boolean>;
}

function serializeSubject(subject: PrismaSubject, questionsCount = 0): SubjectWithCount {
  return {
    id: subject.id,
    focusId: subject.focusId,
    name: subject.name,
    description: subject.description,
    createdAt: subject.createdAt.toISOString(),
    updatedAt: subject.updatedAt.toISOString(),
    deletedAt: subject.deletedAt?.toISOString() ?? null,
    questionsCount
  };
}

export class PrismaSubjectRepository implements ISubjectRepository {
  constructor(private readonly db: WriteClient = prisma, private readonly ids?: { id: string; options: string[] }) {}

  async findAllByFocusId(focusId: string, userId: string): Promise<SubjectWithCount[]> {
    // 1. Valida se o foco pertence ao usuário
    const focus = await this.db.focus.findFirst({
      where: { id: focusId, userId, deletedAt: null }
    });
    if (!focus) return [];

    const subjects = await this.db.subject.findMany({
      where: {
        focusId,
        deletedAt: null
      },
      include: {
        _count: {
          select: { questions: { where: { deletedAt: null } } }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    return subjects.map(s => ({
      id: s.id,
      focusId: s.focusId,
      name: s.name,
      description: s.description,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
      deletedAt: s.deletedAt ? s.deletedAt.toISOString() : null,
      questionsCount: s._count.questions
    }));
  }

  async findById(id: string, userId: string): Promise<SubjectWithCount | null> {
    const subject = await this.db.subject.findFirst({
      where: {
        id,
        deletedAt: null,
        focus: {
          userId,
          deletedAt: null
        }
      },
      include: { _count: { select: { questions: { where: { deletedAt: null } } } } }
    });

    if (!subject) return null;

    return serializeSubject(subject, subject._count.questions);
  }

  async create(data: CreateSubjectData, userId: string): Promise<Subject> {
    return inTransaction(this.db, async (tx) => {
      // Bloqueio FOR SHARE no foco pai garante que nenhuma exclusão concorrente
      // deixe uma matéria ativa órfã (o softDelete do foco aguarda ou falha este create com 404).
      const activeFocus = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM foci
        WHERE id = ${data.focusId}::uuid
          AND "userId" = ${userId}::uuid
          AND "deletedAt" IS NULL
        FOR SHARE
      `;
      if (activeFocus.length === 0) throw new AppError('Foco não encontrado ou não pertence ao usuário', 404);

      const subject = await tx.subject.create({
        data: { id: this.ids?.id, focusId: data.focusId, name: data.name, description: data.description }
      });
      await recordSubjectUpsert(tx, userId, subject);
      return serializeSubject(subject);
    });
  }

  async update(id: string, userId: string, data: UpdateSubjectData): Promise<Subject | null> {
    return inTransaction(this.db, async (tx) => {
      const result = await tx.subject.updateMany({
        where: { id, deletedAt: null, focus: { userId, deletedAt: null } },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.description !== undefined && { description: data.description })
        }
      });
      if (result.count === 0) return null;

      const subject = await tx.subject.findUniqueOrThrow({ where: { id } });
      await recordSubjectUpsert(tx, userId, subject);
      return serializeSubject(subject);
    });
  }

  async softDelete(id: string, userId: string): Promise<boolean> {
    return inTransaction(this.db, async (tx) => {
      const subject = await tx.subject.findFirst({
        where: {
          id,
          deletedAt: null,
          focus: { userId, deletedAt: null }
        }
      });

      if (!subject) return false;

      const now = new Date();

      const questions = await tx.question.findMany({
        where: { subjectId: id, deletedAt: null },
        select: { id: true }
      });
      const deleted = await tx.subject.updateMany({
        where: { id, deletedAt: null, focus: { userId, deletedAt: null } },
        data: { deletedAt: now, updatedAt: now }
      });
      if (deleted.count === 0) return false;

      await tx.question.updateMany({
        where: { subjectId: id, deletedAt: null },
        data: { deletedAt: now, updatedAt: now }
      });

      for (const question of questions) {
        await recordTombstone(tx, {
          userId,
          entityType: ContentSyncEntityType.QUESTION,
          entityId: question.id,
          parentId: id,
          deletedAt: now
        });
      }
      await recordTombstone(tx, {
        userId,
        entityType: ContentSyncEntityType.SUBJECT,
        entityId: id,
        parentId: subject.focusId,
        deletedAt: now
      });

      return true;
    });
  }
}

export class InMemorySubjectRepository implements ISubjectRepository {
  public subjects: PrismaSubject[] = [];
  public fociRef: import('../generated/prisma/client.js').Focus[] = [];
  public questionsRef?: { id: string; subjectId: string; deletedAt: Date | null }[];

  constructor(
    fociRef: import('../generated/prisma/client.js').Focus[] = [],
    questionsRef?: { id: string; subjectId: string; deletedAt: Date | null }[]
  ) {
    this.fociRef = fociRef;
    this.questionsRef = questionsRef;
  }

  async findAllByFocusId(focusId: string, userId: string): Promise<SubjectWithCount[]> {
    const focus = this.fociRef.find(f => f.id === focusId && f.userId === userId && f.deletedAt === null);
    if (!focus) return [];

    return this.subjects
      .filter(s => s.focusId === focusId && s.deletedAt === null)
      .map(s => {
        const questionsCount = (this.questionsRef || []).filter(q => q.subjectId === s.id && q.deletedAt === null).length;
        return {
          id: s.id,
          focusId: s.focusId,
          name: s.name,
          description: s.description,
          createdAt: s.createdAt.toISOString(),
          updatedAt: s.updatedAt.toISOString(),
          deletedAt: s.deletedAt ? s.deletedAt.toISOString() : null,
          questionsCount
        };
      });
  }

  async findById(id: string, userId: string): Promise<SubjectWithCount | null> {
    const subject = this.subjects.find(s => s.id === id && s.deletedAt === null);
    if (!subject) return null;

    const focus = this.fociRef.find(f => f.id === subject.focusId && f.userId === userId && f.deletedAt === null);
    if (!focus) return null;

    const questionsCount = (this.questionsRef || []).filter(q => q.subjectId === subject.id && q.deletedAt === null).length;

    return {
      ...serializeSubject(subject, questionsCount)
    };
  }

  async create(data: CreateSubjectData, userId: string): Promise<Subject> {
    const focus = this.fociRef.find(f => f.id === data.focusId && f.userId === userId && f.deletedAt === null);
    if (!focus) {
      throw new AppError('Foco não encontrado ou não pertence ao usuário', 404);
    }

    const subject: PrismaSubject = {
      id: crypto.randomUUID(),
      focusId: data.focusId,
      name: data.name,
      description: data.description || null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null
    };
    this.subjects.push(subject);
    return serializeSubject(subject);
  }

  async update(id: string, userId: string, data: UpdateSubjectData): Promise<Subject | null> {
    const subject = this.subjects.find(s => s.id === id && s.deletedAt === null);
    if (!subject) return null;

    const focus = this.fociRef.find(f => f.id === subject.focusId && f.userId === userId && f.deletedAt === null);
    if (!focus) return null;

    if (data.name !== undefined) subject.name = data.name;
    if (data.description !== undefined) subject.description = data.description;
    subject.updatedAt = new Date();

    return serializeSubject(subject);
  }

  async softDelete(id: string, userId: string): Promise<boolean> {
    const subject = this.subjects.find(s => s.id === id && s.deletedAt === null);
    if (!subject) return false;

    const focus = this.fociRef.find(f => f.id === subject.focusId && f.userId === userId && f.deletedAt === null);
    if (!focus) return false;

    const now = new Date();
    subject.deletedAt = now;

    if (this.questionsRef) {
      this.questionsRef
        .filter(q => q.subjectId === id && q.deletedAt === null)
        .forEach(q => { q.deletedAt = now; });
    }

    return true;
  }
}
