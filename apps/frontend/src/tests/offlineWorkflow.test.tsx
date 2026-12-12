import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../db/index.js';
import { acknowledge, createFocus, createQuestion, createQuiz, createSubject, deleteFocus, updateQuestion, type Manifest } from '../db/offline.js';
import { getLocalQuizSessionForActiveAccount, recordOfflineAnswer, completeOfflineSession } from '../db/quizSessions.js';
import { readStatistics } from '../services/statistics.js';
import { claimPendingForActiveAccount } from '../db/outbox.js';
import { QuizMode, QuestionType, DiscursiveAssessment } from '@bokken/shared';

test('cria uma hierarquia, corrige, reabre e sincroniza um quiz sem perder a versão estudada', async t => {
  t.after(() => db.delete());
  const userId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const date = new Date().toISOString();
  await db.session.put({ userId, key: 'active_session', token, savedAt: Date.now(),
    user: { id: userId, name: 'Teste', email: 'local@example.invalid', timezone: 'UTC', createdAt: date } });
  const focus = await createFocus({ name: 'Foco' }, token);
  const subject = await createSubject({ focusId: focus.id, name: 'Matéria' }, token);
  const input = { subjectId: subject.id, type: QuestionType.DISCURSIVE, statement: 'Qual capital?', expectedAnswer: 'Brasília' };
  const q = await createQuestion(input, token);
  const quiz = await createQuiz({ mode: QuizMode.SUBJECT, subjectId: subject.id }, token);
  await updateQuestion(q.id, { ...input, expectedAnswer: 'Outra resposta' }, token);
  db.close();
  await db.open();
  const session = await getLocalQuizSessionForActiveAccount(userId, quiz.id);
  assert.equal(session?.questions[0].snapshot.expectedAnswer, 'Brasília');
  await recordOfflineAnswer(userId, quiz.id, session!.questions[0].id, {
    type: QuestionType.DISCURSIVE, assessment: DiscursiveAssessment.CORRECT, timeSpentSeconds: 3
  });
  await completeOfflineSession(userId, quiz.id);
  assert.equal((await claimPendingForActiveAccount())?.operations.length, 0);
  const stats = await readStatistics(userId);
  assert.deepEqual(stats.local.map(b => b.metric).sort(), ['completed', 'correct', 'started']);
  const changes = await db.changes.toArray();
  assert.deepEqual(changes.map(c => c.kind), ['foci', 'subjects', 'questions', 'quiz', 'questions']);
  const version = '2025-01-01T00:00:00.000Z';
  for (const change of changes.slice(0,3)) await acknowledge(change,version);
  const [manifest, update] = await db.changes.toArray();
  assert.equal((manifest.data as Manifest).items[0].version, version);
  assert.equal(update.base, version);
  await acknowledge(manifest,date);
  assert.equal((await claimPendingForActiveAccount())?.operations.length, 1);
  await assert.rejects(deleteFocus(focus.id, 'wrong-account'));
  await deleteFocus(focus.id, token);
  assert.equal(await db.questions.count(), 0);
  assert.equal(await db.corrections.count(), 0);
  assert.equal((await getLocalQuizSessionForActiveAccount(userId, quiz.id))?.totalCorrect, 1);
});
