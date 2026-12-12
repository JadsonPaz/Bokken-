import { FocusWithCount, SubjectWithCount, Question, PaginatedResponse } from '@bokken/shared';
import { db, type BokkenDatabase } from './index.js';
import type { LocalQuestion } from './types.js';

export async function getLocalFoci(
  userId: string,
  database: BokkenDatabase = db
): Promise<FocusWithCount[]> {
  const localFoci = await database.foci
    .where('userId')
    .equals(userId)
    .filter(f => f.deletedAt === null)
    .reverse()
    .sortBy('createdAt');

  const result: FocusWithCount[] = [];

  for (const focus of localFoci) {
    const subjects = await database.subjects
      .where('[userId+focusId]')
      .equals([userId, focus.id])
      .filter(s => s.deletedAt === null)
      .toArray();

    let questionsCount = 0;
    for (const subject of subjects) {
      const qCount = await database.questions
        .where('[userId+subjectId]')
        .equals([userId, subject.id])
        .filter(q => q.deletedAt === null)
        .count();
      questionsCount += qCount;
    }

    result.push({
      id: focus.id,
      userId: focus.userId,
      name: focus.name,
      description: focus.description,
      color: focus.color,
      createdAt: focus.createdAt,
      updatedAt: focus.updatedAt,
      deletedAt: focus.deletedAt,
      subjectsCount: subjects.length,
      questionsCount
    });
  }

  return result;
}

export async function getLocalFocus(
  userId: string,
  focusId: string,
  database: BokkenDatabase = db
): Promise<FocusWithCount | null> {
  const focus = await database.foci.get([userId, focusId]);
  if (!focus || focus.deletedAt !== null) return null;

  const subjects = await database.subjects
    .where('[userId+focusId]')
    .equals([userId, focus.id])
    .filter(s => s.deletedAt === null)
    .toArray();

  let questionsCount = 0;
  for (const subject of subjects) {
    const qCount = await database.questions
      .where('[userId+subjectId]')
      .equals([userId, subject.id])
      .filter(q => q.deletedAt === null)
      .count();
    questionsCount += qCount;
  }

  return {
    id: focus.id,
    userId: focus.userId,
    name: focus.name,
    description: focus.description,
    color: focus.color,
    createdAt: focus.createdAt,
    updatedAt: focus.updatedAt,
    deletedAt: focus.deletedAt,
    subjectsCount: subjects.length,
    questionsCount
  };
}

export async function getLocalSubjects(
  userId: string,
  focusId: string,
  database: BokkenDatabase = db
): Promise<SubjectWithCount[]> {
  const localSubjects = await database.subjects
    .where('[userId+focusId]')
    .equals([userId, focusId])
    .filter(s => s.deletedAt === null)
    .sortBy('createdAt');

  const result: SubjectWithCount[] = [];

  for (const subject of localSubjects) {
    const questionsCount = await database.questions
      .where('[userId+subjectId]')
      .equals([userId, subject.id])
      .filter(q => q.deletedAt === null)
      .count();

    result.push({
      id: subject.id,
      focusId: subject.focusId,
      name: subject.name,
      description: subject.description,
      createdAt: subject.createdAt,
      updatedAt: subject.updatedAt,
      deletedAt: subject.deletedAt,
      questionsCount
    });
  }

  return result;
}

export async function getLocalSubject(
  userId: string,
  subjectId: string,
  database: BokkenDatabase = db
): Promise<SubjectWithCount | null> {
  const subject = await database.subjects.get([userId, subjectId]);
  if (!subject || subject.deletedAt !== null) return null;

  const questionsCount = await database.questions
    .where('[userId+subjectId]')
    .equals([userId, subject.id])
    .filter(q => q.deletedAt === null)
    .count();

  return {
    id: subject.id,
    focusId: subject.focusId,
    name: subject.name,
    description: subject.description,
    createdAt: subject.createdAt,
    updatedAt: subject.updatedAt,
    deletedAt: subject.deletedAt,
    questionsCount
  };
}

function mapLocalQuestionToShared(lq: LocalQuestion): Question {
  return {
    id: lq.id,
    subjectId: lq.subjectId,
    type: lq.type,
    statement: lq.statement,
    explanation: null,
    expectedAnswer: null,
    options: lq.options.map(opt => ({
      id: opt.id,
      questionId: lq.id,
      text: opt.text,
      isCorrect: false, // Oculto por segurança no cliente
      orderIndex: opt.orderIndex,
      createdAt: lq.createdAt,
      updatedAt: lq.updatedAt
    })),
    createdAt: lq.createdAt,
    updatedAt: lq.updatedAt,
    deletedAt: lq.deletedAt
  };
}

export async function getLocalQuestions(
  userId: string,
  subjectId: string,
  params: { search?: string; page?: number; limit?: number },
  database: BokkenDatabase = db
): Promise<PaginatedResponse<Question>> {
  let questions = await database.questions
    .where('[userId+subjectId]')
    .equals([userId, subjectId])
    .filter(q => q.deletedAt === null)
    .toArray();

  if (params.search && params.search.trim().length > 0) {
    const term = params.search.trim().toLowerCase();
    questions = questions.filter(q => q.statement.toLowerCase().includes(term));
  }

  // Ordenação descendente por criação
  questions.sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : 0));

  const total = questions.length;
  const page = Math.max(1, params.page || 1);
  const limit = Math.min(100, Math.max(1, params.limit || 10));
  const totalPages = Math.ceil(total / limit);
  const skip = (page - 1) * limit;
  const pagedItems = questions.slice(skip, skip + limit);

  return {
    items: await Promise.all(pagedItems.map(async row => {
      const question = mapLocalQuestionToShared(row);
      const correction = await database.corrections.get([userId, row.id]);
      if (!correction || correction.updatedAt !== row.updatedAt) return question;
      return { ...question, ...correction.snapshot, options: question.options?.map(option => ({
        ...option, isCorrect: correction.snapshot.options.find(o => o.id === option.id)?.isCorrect ?? false
      })) };
    })),
    total,
    page,
    limit,
    totalPages
  };
}
