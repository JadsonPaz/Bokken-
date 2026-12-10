import { createClient } from '../db/createClient.js';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PrismaClient } from '../generated/prisma/client.js';
import { QuestionType } from '@bokken/shared';
import { createSrsRouter } from '../routes/srs.js';
import { errorHandler } from '../middlewares/errorHandler.js';
import { PrismaQuestionRepository } from '../repositories/questionRepository.js';
import { QuestionService } from '../services/questionService.js';
import { SrsService } from '../services/srsService.js';
import { SrsController } from '../controllers/srsController.js';
import { generateToken } from '../utils/jwt.js';

const databaseUrl = process.env.QUIZ_TEST_DATABASE_URL;

describe('SRS backend — integração PostgreSQL', { skip: !databaseUrl }, () => {
  let db: PrismaClient;
  let app: express.Express;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl = '';
  let userId = '';
  let otherUserId = '';
  let otherFocusId = '';
  let otherSubjectId = '';
  let otherQuestionId = '';
  let otherRevisionId = '';
  let focusId = '';
  let subjectId = '';
  let questionId = '';
  let revisionId = '';
  let oldRevisionId = '';
  let token = '';
  let service: SrsService;

  before(async () => {
    assert.ok(databaseUrl, 'QUIZ_TEST_DATABASE_URL é obrigatória para integração SRS.');
    const url = new URL(databaseUrl);
    assert.equal(url.pathname.replace(/^\//, ''), 'bokken_quiz_test', 'Integração SRS permite somente bokken_quiz_test.');
    assert.equal(url.hostname, '127.0.0.1', 'Host de teste PostgreSQL autorizado: 127.0.0.1.');
    assert.equal(url.port, '5433', 'Porta publicada de teste PostgreSQL autorizada: 5433.');
    db = createClient(databaseUrl);
    await db.$connect();
    const [target] = await db.$queryRaw<Array<{ database: string; host: string; port: number }>>`SELECT current_database() AS database, inet_server_addr()::text AS host, inet_server_port() AS port`;
    assert.equal(target.database, 'bokken_quiz_test');
    assert.match(target.host, /^\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?$/);
    assert.equal(Number(target.port), 5432);
    const [table] = await db.$queryRaw<Array<{ exists: boolean }>>`SELECT to_regclass('public.srs_review_events') IS NOT NULL AS exists`;
    assert.equal(table.exists, true, 'A migração SRS deve estar aplicada no banco autorizado.');

    userId = crypto.randomUUID(); otherUserId = crypto.randomUUID();
    focusId = crypto.randomUUID(); subjectId = crypto.randomUUID();
    otherFocusId = crypto.randomUUID(); otherSubjectId = crypto.randomUUID();
    await db.user.createMany({ data: [
      { id: userId, email: `srs-${userId}@example.invalid`, name: 'SRS integration', passwordHash: 'not-a-login', timezone: 'UTC' },
      { id: otherUserId, email: `srs-${otherUserId}@example.invalid`, name: 'SRS other user', passwordHash: 'not-a-login', timezone: 'UTC' }
    ] });
    await db.focus.create({ data: { id: focusId, userId, name: 'SRS focus' } });
    await db.subject.create({ data: { id: subjectId, focusId, name: 'SRS subject' } });
    await db.focus.create({ data: { id: otherFocusId, userId: otherUserId, name: 'Other SRS focus' } });
    await db.subject.create({ data: { id: otherSubjectId, focusId: otherFocusId, name: 'Other SRS subject' } });
    const questionService = new QuestionService(new PrismaQuestionRepository(db));
    const created = await questionService.createQuestion(userId, { subjectId, type: QuestionType.MULTIPLE_CHOICE, statement: 'Version one?', explanation: 'private reason', options: [
      { text: 'right', isCorrect: true, orderIndex: 0 }, { text: 'wrong', isCorrect: false, orderIndex: 1 }
    ] });
    questionId = created.id;
    const initialRevision = await db.questionRevision.findFirstOrThrow({ where: { questionId }, orderBy: { revision: 'desc' } });
    oldRevisionId = initialRevision.id;
    const otherCreated = await questionService.createQuestion(otherUserId, { subjectId: otherSubjectId, type: QuestionType.DISCURSIVE, statement: 'Explain the concept?', expectedAnswer: 'Expected concept explanation.', explanation: 'Review guide.' });
    otherQuestionId = otherCreated.id;
    otherRevisionId = (await db.questionRevision.findFirstOrThrow({ where: { questionId: otherQuestionId } })).id;
    await questionService.updateQuestion(questionId, userId, { statement: 'Version two?' });
    revisionId = (await db.questionRevision.findFirstOrThrow({ where: { questionId }, orderBy: { revision: 'desc' } })).id;
    service = new SrsService(db);
    token = generateToken({ userId, email: `srs-${userId}@example.invalid` });

    app = express(); app.use(express.json()); app.use('/api/srs', createSrsRouter(new SrsController(service))); app.use(errorHandler);
    server = app.listen(0);
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    baseUrl = `http://127.0.0.1:${address.port}/api/srs`;
  });

  after(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (db) await db.$disconnect();
  });

  it('registra revisão, atualiza contadores, preserva versão e separa progresso por revisão', async () => {
    const eventId = crypto.randomUUID();
    const first = await service.submitReview(userId, { eventId, questionId, revisionId, rating: 'GOOD', reviewedAt: new Date().toISOString() });
    assert.equal((first.progress as { totalAttempts: number }).totalAttempts, 1);
    assert.equal((first.progress as { totalCorrect: number }).totalCorrect, 1);
    assert.equal(await db.srsReviewEvent.count({ where: { userId, revisionId } }), 1);
    assert.equal(await db.questionSRSProgress.count({ where: { userId, revisionId } }), 1);
    const late = await service.submitReview(userId, { eventId: crypto.randomUUID(), questionId, revisionId: oldRevisionId, rating: 'AGAIN', reviewedAt: '2026-01-01T12:00:00.000Z' });
    assert.equal((late.progress as { totalIncorrect: number }).totalIncorrect, 1);
    assert.equal(await db.questionSRSProgress.count({ where: { userId, revisionId: oldRevisionId } }), 1);
    assert.equal(await db.questionSRSProgress.count({ where: { userId, revisionId } }), 1);
    const oldHistory = await db.srsReviewEvent.findFirstOrThrow({ where: { userId, revisionId: oldRevisionId } });
    assert.equal(oldHistory.reviewedAt.toISOString(), '2026-01-01T12:00:00.000Z');
    assert.ok(oldHistory.receivedAt.getTime() > oldHistory.reviewedAt.getTime());
    const official = await db.questionSRSProgress.findUniqueOrThrow({ where: { userId_revisionId: { userId, revisionId: oldRevisionId } } });
    assert.equal(official.lastAttemptAt?.toISOString(), oldHistory.receivedAt.toISOString());
    assert.equal(official.nextReviewAt?.getTime(), oldHistory.receivedAt.getTime() + 86400000);
  });

  it('reenvio idêntico retorna o resultado original sem incrementar; payload diferente conflita', async () => {
    const eventId = crypto.randomUUID();
    const input = { eventId, questionId, revisionId, rating: 'HARD' as const, reviewedAt: '2026-01-02T12:00:00.000Z' };
    const first = await service.submitReview(userId, input);
    const replay = await service.submitReview(userId, input);
    assert.deepEqual(replay.progress, first.progress);
    assert.equal(await db.srsReviewEvent.count({ where: { userId, idempotencyKey: eventId } }), 1);
    await assert.rejects(service.submitReview(userId, { ...input, rating: 'EASY' }), (error: { statusCode?: number }) => error.statusCode === 409);
    await assert.rejects(service.submitReview(userId, { ...input, eventId: crypto.randomUUID(), reviewedAt: new Date(Date.now() + 6 * 60 * 1000).toISOString() }), (error: { statusCode?: number }) => error.statusCode === 400);
    await assert.rejects(service.submitReview(userId, { ...input, eventId: crypto.randomUUID(), revisionId: otherRevisionId }), (error: { statusCode?: number }) => error.statusCode === 409);
    await assert.rejects(db.srsReviewEvent.update({ where: { id: eventId }, data: { rating: 'EASY' } }));
    assert.equal((await db.srsReviewEvent.findUniqueOrThrow({ where: { id: eventId } })).rating, 'HARD');
  });

  it('serializa chamadas paralelas da mesma chave e eventos distintos para a mesma versão', async () => {
    const duplicateId = crypto.randomUUID();
    const duplicateInput = { eventId: duplicateId, questionId, revisionId, rating: 'GOOD' as const, reviewedAt: new Date().toISOString() };
    const duplicateResults = await Promise.all([service.submitReview(userId, duplicateInput), service.submitReview(userId, duplicateInput)]);
    assert.deepEqual(duplicateResults[0].progress, duplicateResults[1].progress);
    assert.equal(await db.srsReviewEvent.count({ where: { userId, idempotencyKey: duplicateId } }), 1);

    const concurrent = await Promise.all(['AGAIN', 'HARD', 'GOOD', 'EASY'].map(rating => service.submitReview(userId, {
      eventId: crypto.randomUUID(), questionId, revisionId, rating: rating as 'AGAIN' | 'HARD' | 'GOOD' | 'EASY', reviewedAt: new Date().toISOString()
    })));
    const persisted = await db.srsReviewEvent.findMany({ where: { userId, revisionId } });
    const seq = persisted.map(event => event.sequence);
    assert.equal(new Set(seq).size, seq.length);
    assert.equal(Math.max(...seq) - Math.min(...seq) + 1, seq.length);
    const progress = await db.questionSRSProgress.findUniqueOrThrow({ where: { userId_revisionId: { userId, revisionId } } });
    assert.equal(progress.totalAttempts, persisted.length);
    assert.equal(progress.totalCorrect + progress.totalIncorrect, progress.totalAttempts);
  });

  it('processa eventos simultâneos com escopos de usuário independentes e entrega correção discursiva', async () => {
    const [a, b] = await Promise.all([
      service.submitReview(userId, { eventId: crypto.randomUUID(), questionId, revisionId, rating: 'GOOD', reviewedAt: new Date().toISOString() }),
      service.submitReview(otherUserId, { eventId: crypto.randomUUID(), questionId: otherQuestionId, revisionId: otherRevisionId, rating: 'EASY', reviewedAt: new Date().toISOString() })
    ]);
    assert.equal((a.progress as { totalAttempts: number }).totalAttempts > 0, true);
    assert.equal((b.progress as { totalAttempts: number }).totalAttempts, 1);
    const packageResult = await service.getCorrectionPackages(otherUserId, [{ questionId: otherQuestionId, revisionId: otherRevisionId }]);
    const correction = packageResult.packages[0]?.correction as { expectedAnswer?: string; explanation?: string };
    assert.equal(correction.expectedAnswer, 'Expected concept explanation.');
    assert.equal(correction.explanation, 'Review guide.');
  });

  it('faz rollback do progresso quando a inserção do evento viola unicidade global', async () => {
    const sharedEventId = crypto.randomUUID();
    await service.submitReview(userId, { eventId: sharedEventId, questionId, revisionId, rating: 'GOOD', reviewedAt: new Date().toISOString() });
    await new QuestionService(new PrismaQuestionRepository(db)).updateQuestion(otherQuestionId, otherUserId, { statement: 'Edited for rollback verification?' });
    const untouchedRevisionId = (await db.questionRevision.findFirstOrThrow({ where: { questionId: otherQuestionId }, orderBy: { revision: 'desc' } })).id;
    await assert.rejects(service.submitReview(otherUserId, { eventId: sharedEventId, questionId: otherQuestionId, revisionId: untouchedRevisionId, rating: 'AGAIN', reviewedAt: new Date().toISOString() }), (error: { statusCode?: number }) => error.statusCode === 409);
    assert.equal(await db.srsReviewEvent.count({ where: { userId: otherUserId, idempotencyKey: sharedEventId } }), 0);
    assert.equal(await db.questionSRSProgress.count({ where: { userId: otherUserId, revisionId: untouchedRevisionId } }), 0, 'A gravação do agregado deve ter sido revertida junto com o evento recusado.');
  });

  it('autentica rotas, valida IDs e pagina, isola contas, lista filas e serve pacote versionado privado', async () => {
    const unauthenticated = await fetch(`${baseUrl}/summary`);
    assert.equal(unauthenticated.status, 401);
    const invalid = await fetch(`${baseUrl}/questions/not-a-uuid/progress`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(invalid.status, 400);
    const invalidPage = await fetch(`${baseUrl}/cards?page=0`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(invalidPage.status, 400);
    const summaryResponse = await fetch(`${baseUrl}/summary?focusId=${focusId}&subjectId=${subjectId}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(summaryResponse.status, 200);
    const summary = await summaryResponse.json() as { summary: { totalQuestions: number } };
    assert.equal(summary.summary.totalQuestions, 1);
    const reviewResponse = await fetch(`${baseUrl}/reviews`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ eventId: crypto.randomUUID(), questionId, revisionId, rating: 'AGAIN', reviewedAt: new Date().toISOString() }) });
    assert.equal(reviewResponse.status, 201);
    const packageResponse = await fetch(`${baseUrl}/correction-packages`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ items: [{ questionId, revisionId }] }) });
    assert.equal(packageResponse.status, 200);
    const packageBody = await packageResponse.json() as { packages: Array<{ userId: string; revisionId: string; correction: { explanation?: string } }> };
    assert.equal(packageBody.packages[0]?.userId, userId);
    assert.equal(packageBody.packages[0]?.revisionId, revisionId);
    assert.equal(packageBody.packages[0]?.correction.explanation, 'private reason');
    await assert.rejects(service.getCorrectionPackages(otherUserId, [{ questionId, revisionId }]), (error: { statusCode?: number }) => error.statusCode === 404);
    await assert.rejects(service.submitReview(otherUserId, { eventId: crypto.randomUUID(), questionId, revisionId, rating: 'GOOD', reviewedAt: new Date().toISOString() }), (error: { statusCode?: number }) => error.statusCode === 404);
    const forgedIdentity = await fetch(`${baseUrl}/reviews`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ eventId: crypto.randomUUID(), questionId, revisionId, rating: 'GOOD', reviewedAt: new Date().toISOString(), userId: otherUserId }) });
    assert.equal(forgedIdentity.status, 400, 'O contrato não aceita userId enviado pelo cliente.');
  });

  it('mantém o tipo histórico e rejeita mutações e pares de versão inválidos', async () => {
    const questions = new QuestionService(new PrismaQuestionRepository(db));
    const question = await questions.createQuestion(userId, { subjectId, type: QuestionType.DISCURSIVE, statement: 'Qual a definição?', expectedAnswer: 'Definição original' });
    const original = await db.questionRevision.findFirstOrThrow({ where: { questionId: question.id } });
    await questions.updateQuestion(question.id, userId, { type: QuestionType.MULTIPLE_CHOICE, options: [
      { text: 'A', orderIndex: 0, isCorrect: true }, { text: 'B', orderIndex: 1, isCorrect: false }
    ] });
    const { packages } = await service.getCorrectionPackages(userId, [{ questionId: question.id, revisionId: original.id }]);
    assert.equal(packages[0]?.questionType, QuestionType.DISCURSIVE);
    await questions.updateQuestion(question.id, userId, { type: QuestionType.DISCURSIVE, expectedAnswer: 'Definição original' });
    const restored = await db.questionRevision.findFirstOrThrow({ where: { questionId: question.id }, orderBy: { revision: 'desc' } });
    assert.equal(restored.revision, 3);
    assert.equal(restored.contentHash, original.contentHash);
    assert.notEqual(restored.id, original.id);
    await assert.rejects(db.questionRevision.update({ where: { id: original.id }, data: { revision: 99 } }));
    await assert.rejects(db.questionRevision.delete({ where: { id: original.id } }));
    await assert.rejects(db.questionSRSProgress.create({ data: { userId, questionId, revisionId: original.id } }), { code: 'P2003' });
    const eventId = crypto.randomUUID();
    await assert.rejects(db.srsReviewEvent.create({ data: {
      id: eventId, idempotencyKey: eventId, userId, questionId, revisionId: original.id, rating: 'GOOD',
      reviewedAt: new Date(), payloadHash: '0'.repeat(64), sequence: 1, result: {}
    } }), { code: 'P2003' });
    assert.equal(await db.srsReviewEvent.count({ where: { id: eventId } }), 0);
    assert.equal(await db.questionSRSProgress.count({ where: { revisionId: original.id } }), 0);
  });

  it('não oferece conteúdo excluído para revisão, mas mantém histórico consultável', async () => {
    const eventId = crypto.randomUUID();
    await service.submitReview(userId, { eventId, questionId, revisionId, rating: 'AGAIN', reviewedAt: new Date().toISOString() });
    const deletedAt = new Date();
    await db.question.update({ where: { id: questionId }, data: { deletedAt } });
    await service.submitReview(userId, { eventId: crypto.randomUUID(), questionId, revisionId, rating: 'GOOD', reviewedAt: new Date(deletedAt.getTime() - 1000).toISOString() });
    await assert.rejects(service.submitReview(userId, { eventId: crypto.randomUUID(), questionId, revisionId, rating: 'GOOD', reviewedAt: new Date(deletedAt.getTime() + 1000).toISOString() }), (error: { statusCode?: number }) => error.statusCode === 404);
    const history = await service.getHistory(userId, questionId, 1, 20);
    assert.ok(history.total >= 2, 'Revisões offline anteriores à exclusão permanecem sincronizáveis e consultáveis.');
    assert.equal(await service.listCards(userId, 'ALL', { page: 1, limit: 20, subjectId }).then(result => result.items.some(item => item.questionId === questionId)), false);
  });
});
