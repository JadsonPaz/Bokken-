import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { prisma } from '../db/prisma.js';
import { corrections, syncChange } from '../services/offline.js';
import { QuizService } from '../services/quizService.js';

test('sincroniza uma sessão antiga após edição concorrente e confirma reenvios uma vez', async t => {
  const target = new URL(process.env.DATABASE_URL!);
  assert.deepEqual([target.hostname, target.port, target.pathname], ['127.0.0.1', '5433', '/bokken_quiz_test']);
  t.after(() => prisma.$disconnect());
  const userId = randomUUID();
  const focusId = randomUUID();
  const subjectId = randomUUID();
  const questionId = randomUUID();
  const sessionId = randomUUID();
  const entryId = randomUUID();
  const startedAt = new Date(Date.now() - 86400000).toISOString();
  await prisma.user.create({ data: { id: userId, name: 'Offline', email: userId + '@example.invalid', passwordHash: 'test' } });
  const focus = { id: focusId, key: randomUUID(), action: 'create', kind: 'foci', base: null, data: { name: 'Teste' } };
  const result = await syncChange(userId, focus);
  assert.deepEqual(await syncChange(userId, focus), result);
  await assert.rejects(syncChange(userId, { ...focus, data: { name: 'Diferente' } }), /Operação já usada/);
  await syncChange(userId, { id: subjectId, key: randomUUID(), action: 'create', kind: 'subjects', base: null, data: { focusId, name: 'Teste' } });
  const options = [randomUUID(), randomUUID()];
  const question = { id: questionId, key: randomUUID(), action: 'create', kind: 'questions', base: null, options,
    data: { subjectId, type: 'MULTIPLE_CHOICE', statement: 'Texto antigo', options: [
      { text: 'Sim', isCorrect: true }, { text: 'Não', isCorrect: false }
    ] } };
  const { version, revisionId } = await syncChange(userId, question);
  assert.equal((await corrections(randomUUID(), [questionId])).length, 0);
  const edit = { ...question, key: randomUUID(), base: version, action: 'update', options: [randomUUID(), randomUUID()],
    data: { ...question.data, statement: 'Texto novo' } };
  await syncChange(userId, edit);
  await assert.rejects(syncChange(userId, { ...edit, key: randomUUID() }), /outro dispositivo/);
  const manifest = { key: randomUUID(), action: 'create', kind: 'quiz', base: null, id: sessionId,
    data: { mode: 'GENERAL_ALL', startedAt, items: [{ id: entryId, questionId, version, revisionId, optionIds: options }] } };
  await syncChange(userId, manifest);
  await syncChange(userId, manifest);
  const service = new QuizService(prisma);
  const answer = { type: 'MULTIPLE_CHOICE', selectedOptionId: options[0], timeSpentSeconds: 2, idempotencyKey: randomUUID() };
  await service.answer(userId, sessionId, entryId, answer, startedAt);
  await service.answer(userId, sessionId, entryId, answer, startedAt);
  const session = await service.complete(userId, sessionId, randomUUID(), startedAt);
  assert.equal(session.totalCorrect, 1);
  assert.equal(session.questions[0].snapshot.statement, 'Texto antigo');
  assert.equal(await prisma.questionAttempt.count({ where: { userId } }), 1);
});
