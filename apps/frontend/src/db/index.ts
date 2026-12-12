import type { PendingChange, Correction } from './offline.js';
import type { StudySnapshot, HistoryPage } from '@bokken/shared';
import Dexie, { type Table } from 'dexie';
import type { Card, ReviewEvent, PreparedPackage, ReviewSession, ReviewProgress } from './srsTypes.js';
import type {
  LocalFocus,
  LocalQuizCorrectionPackage,
  LocalOutboxOperation,
  LocalQuestion,
  LocalQuizSession,
  LocalQuizSessionQuestion,
  LocalSession,
  LocalSubject,
  LocalSyncCursor
} from './types.js';

export type { LocalSession } from './types.js';

export class BokkenDatabase extends Dexie {
  practice!: Table<{ userId: string; id: string; questionId: string; clientCreatedAt: string; isCorrect: boolean }, [string, string]>;
  changes!: Table<PendingChange, number>;
  corrections!: Table<Correction, [string,string]>;
  statistics!: Table<{ userId:string; snapshot:StudySnapshot; quizOrder:number; srsOrder:number; checked:string[] }, string>;
  studyHistory!: Table<{userId:string; query:string; snapshotAt:string; data:HistoryPage}, [string,string]>;
  session!: Table<LocalSession, string>;
  srsCards!: Table<Card, [string, string]>;
  srsPackages!: Table<PreparedPackage, [string, string]>;
  srsProgress!: Table<ReviewProgress, [string, string]>;
  srsEvents!: Table<ReviewEvent, [string, string]>;
  srsSessions!: Table<ReviewSession, string>;
  foci!: Table<LocalFocus, [string, string]>;
  subjects!: Table<LocalSubject, [string, string]>;
  questions!: Table<LocalQuestion, [string, string]>;
  quizSessions!: Table<LocalQuizSession, [string, string]>;
  quizSessionQuestions!: Table<LocalQuizSessionQuestion, [string, string]>;
  quizCorrectionPackages!: Table<LocalQuizCorrectionPackage, [string, string]>;
  syncCursors!: Table<LocalSyncCursor, [string, string]>;
  outbox!: Table<LocalOutboxOperation, [string, string]>;

  constructor(databaseName = 'BokkenLocalDB') {
    super(databaseName);
    this.version(1).stores({
      session: 'key, userId'
    });
    this.version(2).stores({
      session: 'key, userId',
      foci: '&[userId+id], userId, id, updatedAt, deletedAt, [userId+updatedAt]',
      subjects: '&[userId+id], userId, id, focusId, updatedAt, deletedAt, [userId+focusId], [userId+updatedAt]',
      questions: '&[userId+id], userId, id, subjectId, type, updatedAt, deletedAt, [userId+subjectId], [userId+updatedAt]',
      quizSessions: '&[userId+id], userId, id, state, startedAt, [userId+state]',
      quizSessionQuestions: '&[userId+id], userId, id, sessionId, questionId, position, status, [userId+sessionId], [userId+sessionId+position]',
      syncCursors: '&[userId+scope], userId, scope, updatedAt',
      outbox: '&[userId+id], userId, id, idempotencyKey, status, createdAt, updatedAt, [userId+idempotencyKey], [userId+status+createdAt], [userId+status+updatedAt], [userId+sessionId+createdAt]'
    });
    this.version(3).stores({
      session: 'key, userId',
      foci: '&[userId+id], userId, id, updatedAt, deletedAt, [userId+updatedAt]',
      subjects: '&[userId+id], userId, id, focusId, updatedAt, deletedAt, [userId+focusId], [userId+updatedAt]',
      questions: '&[userId+id], userId, id, subjectId, type, updatedAt, deletedAt, [userId+subjectId], [userId+updatedAt]',
      quizSessions: '&[userId+id], userId, id, state, startedAt, [userId+state]',
      quizSessionQuestions: '&[userId+id], userId, id, sessionId, questionId, position, status, [userId+sessionId], [userId+sessionId+position]',
      syncCursors: '&[userId+scope], userId, scope, updatedAt',
      outbox: '&[userId+id], userId, id, idempotencyKey, status, queueOrder, createdAt, updatedAt, [userId+idempotencyKey], [userId+status+createdAt], [userId+status+updatedAt], [userId+sessionId+createdAt], [userId+queueOrder]'
    }).upgrade(async transaction => {
      const rows = await transaction.table('outbox').toArray();
      rows.sort((a: any, b: any) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const sequenceByUser = new Map<string, number>();
      for (const row of rows) {
        const next = (sequenceByUser.get(row.userId) ?? 0) + 1;
        sequenceByUser.set(row.userId, next);
        await transaction.table('outbox').update([row.userId, row.id], { queueOrder: next });
      }
    });
    this.version(4).stores({
      session: 'key, userId',
      foci: '&[userId+id], userId, id, updatedAt, deletedAt, [userId+updatedAt]',
      subjects: '&[userId+id], userId, id, focusId, updatedAt, deletedAt, [userId+focusId], [userId+updatedAt]',
      questions: '&[userId+id], userId, id, subjectId, type, updatedAt, deletedAt, [userId+subjectId], [userId+updatedAt]',
      quizSessions: '&[userId+id], userId, id, state, startedAt, [userId+state]',
      quizSessionQuestions: '&[userId+id], userId, id, sessionId, questionId, position, status, [userId+sessionId], [userId+sessionId+position]',
      quizCorrectionPackages: '&[userId+sessionQuestionId], userId, sessionId, questionId, snapshotVersion, [userId+sessionId], [userId+questionId+snapshotVersion]',
      syncCursors: '&[userId+scope], userId, scope, updatedAt',
      outbox: '&[userId+id], userId, id, idempotencyKey, status, queueOrder, createdAt, updatedAt, [userId+idempotencyKey], [userId+status+createdAt], [userId+status+updatedAt], [userId+sessionId+createdAt], [userId+queueOrder]'
    }).upgrade(async transaction => {
      const rows = await transaction.table('quizSessionQuestions').toArray();
      for (const row of rows) {
        if (!row.reviewSnapshot) continue;
        await transaction.table('quizCorrectionPackages').put({
          userId: row.userId,
          sessionId: row.sessionId,
          sessionQuestionId: row.id,
          questionId: row.questionId,
          snapshotVersion: row.snapshotVersion,
          snapshot: row.reviewSnapshot,
          cachedAt: row.cachedAt
        });
        await transaction.table('quizSessionQuestions').where('[userId+id]').equals([row.userId, row.id]).modify((stored: any) => {
          delete stored.reviewSnapshot;
        });
      }
    });
    this.version(5).stores({
      srsCards: '&[userId+revisionId], userId',
      srsPackages: '&[userId+revisionId], userId',
      srsProgress: '&[userId+revisionId], userId',
      srsEvents: '&[userId+eventId], userId, [userId+queueOrder], [userId+revisionId]',
      srsSessions: 'userId'
    });
    this.version(6).stores({ statistics: 'userId', studyHistory: '&[userId+query], userId' });
    this.version(7).stores({ practice: '&[userId+id], userId', changes: '++seq, userId, &[userId+key], [userId+id]', corrections: '&[userId+id], userId' });
  }
}

export const db = new BokkenDatabase();
