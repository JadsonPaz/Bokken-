import { createClient } from '../db/createClient.js';
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PrismaClient } from '../generated/prisma/client.js';
import express from 'express';
import { once } from 'node:events';
import { QuestionType, summarize, accuracy, activity, regularity } from '@bokken/shared';
import { StatisticsService } from '../services/statistics.js';
import { QuizService } from '../services/quizService.js';
import { SrsService } from '../services/srsService.js';
import { QuestionService } from '../services/questionService.js';
import { PrismaQuestionRepository } from '../repositories/questionRepository.js';
import { createStatisticsRouter } from '../routes/statistics.js';
import { errorHandler } from '../middlewares/errorHandler.js';
import { generateToken } from '../utils/jwt.js';

const url = process.env.QUIZ_TEST_DATABASE_URL;
describe('Estatísticas de estudo em PostgreSQL', { skip: !url }, () => {
  let db: PrismaClient, stats: StatisticsService, server: ReturnType<express.Express['listen']>, base: string;
  const id = () => crypto.randomUUID(),
    user = id(),
    other = id(),
    focus = id(),
    subject = id(),
    session = id(),
    entry = id(),
    key = id(),
    review = id();
  const range = { from: '2024-12-31', to: '2025-01-01' };
  const at = '2025-01-01T02:15:00.000Z',
    start = new Date('2024-12-31T18:00:00Z');
  let question: string, revision: string;
  before(async () => {
    const target = new URL(url!);
    assert.deepEqual(
      [target.hostname, target.port, target.pathname],
      ['127.0.0.1', '5433', '/bokken_quiz_test']
    );
    db = createClient(target.href);
    const [dst] = await db.$queryRaw<
      { name: string; host: string; port: number }[]
    >`SELECT current_database() AS name,host(inet_server_addr()) AS host,inet_server_port() AS port`;
    assert.equal(dst.name, 'bokken_quiz_test');
    assert.ok(dst.host);
    assert.equal(dst.port, 5432);
    await db.user.createMany({
      data: [user, other].map((id) => ({
        id,
        name: 'Estatísticas',
        email: id + '@example.invalid',
        passwordHash: 'fixture',
        timezone: 'America/Fortaleza'
      }))
    });
    await db.focus.create({ data: { id: focus, userId: user, name: 'Foco' } });
    await db.subject.create({ data: { id: subject, focusId: focus, name: 'Matéria' } });
    const qs = new QuestionService(new PrismaQuestionRepository(db));
    const q = await qs.createQuestion(user, {
      subjectId: subject,
      type: QuestionType.DISCURSIVE,
      statement: 'Enunciado histórico?',
      expectedAnswer: 'Resposta'
    });
    question = q.id;
    revision = (await db.questionRevision.findFirstOrThrow({ where: { questionId: question } })).id;
    await db.quizSession.create({
      data: { id: session, userId: user, mode: 'SUBJECT', totalQuestions: 1, startedAt: start }
    });
    await db.quizSessionQuestion.create({
      data: {
        id: entry,
        createdAt: start,
        sessionId: session,
        questionId: question,
        position: 0,
        snapshot: {
          type: 'DISCURSIVE',
          statement: 'Enunciado histórico?',
          expectedAnswer: 'Resposta',
          explanation: null,
          options: []
        }
      }
    });
    const quiz = new QuizService(db);
    const ops = {
      operations: [
        {
          operation: 'ANSWER_QUESTION',
          idempotencyKey: key,
          sessionId: session,
          sessionQuestionId: entry,
          studiedAt: at,
          answer: { type: 'DISCURSIVE', assessment: 'CORRECT', timeSpentSeconds: 0 }
        },
        { operation: 'COMPLETE_SESSION', idempotencyKey: id(), sessionId: session, studiedAt: at }
      ]
    };
    for (let i = 0; i < 2; i++) assert.ok((await quiz.push(user, ops)).every((r) => r.status === 'SYNCED'));
    const srs = new SrsService(db);
    for (const [index, rating] of (['AGAIN', 'HARD', 'GOOD', 'EASY'] as const).entries()) {
      const event = {
        eventId: index === 0 ? review : id(),
        questionId: question,
        revisionId: revision,
        rating,
        reviewedAt: index === 0 ? at : '2025-01-01T04:00:00.000Z'
      };
      await srs.submitReview(user, event);
      await srs.submitReview(user, event);
    }
    stats = new StatisticsService(db);
    const app = express();
    app.use(express.json());
    app.use('/stats', createStatisticsRouter(stats));
    app.use(errorHandler);
    server = app.listen(0);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    base = 'http://127.0.0.1:' + address.port + '/stats';
  });
  after(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
    await db?.$disconnect();
  });
  it('preserva o dia civil offline e separa denominadores e versões', async () => {
    const attempt = await db.questionAttempt.findFirstOrThrow({
      where: { userId: user, idempotencyKey: key }
    });
    assert.equal(attempt.clientCreatedAt.toISOString(), at);
    assert.equal(attempt.clientStudyDate, '2024-12-31');
    const data = await stats.snapshot(user, [key, review]);
    assert.deepEqual(new Set(data.accepted), new Set(['q:' + key, 's:' + review]));
    const { total, daily, areas } = summarize(data, range);
    assert.equal(total.correct, 1);
    assert.equal(accuracy(total), 100);
    assert.equal(total.started, 1);
    assert.equal(total.completed, 1);
    for (const r of ['AGAIN', 'HARD', 'GOOD', 'EASY'] as const) assert.equal(total[r], 1);
    assert.equal(activity(daily['2024-12-31']!), 2);
    assert.equal(activity(daily['2025-01-01']!), 3);
    assert.equal(areas[0]?.mastered, 1);
    assert.equal(total.masteredDay, 1);
    assert.equal(total.learningDay, 0);
    assert.equal(regularity(daily, '2025-01-01').current, 2);
    assert.equal(summarize(data, { ...range, subjectId: id() }).total.correct, 0);
  });
  it('pagina em ordem estável, valida filtros e exige a identidade do JWT', async () => {
    const token = generateToken({ userId: user, email: user + '@example.invalid' });
    const query = '?from=' + range.from + '&to=' + range.to;
    assert.equal((await fetch(base + '/summary' + query)).status, 401);
    for (const path of [
      '/history' + query + '&page=0',
      '/calendar?from=2025-02-30&to=2025-03-01',
      '/summary' + query + '&userId=' + other
    ]) {
      assert.equal((await fetch(base + path, { headers: { authorization: 'Bearer ' + token } })).status, 400);
    }
    const history = await stats.history(user, range, 1, 3),
      next = await stats.history(user, range, 2, 3);
    assert.ok(history.hasMore);
    assert.equal(next.hasMore, false);
    const all = [...history.items, ...next.items];
    assert.equal(new Set(all.map((i) => i.id)).size, 6);
    assert.ok(all.every((v, i) => i === 0 || all[i - 1]!.at >= v.at));
    assert.equal(all.find((i) => i.kind === 'srs')?.revisionId, revision);
    assert.equal((await stats.history(other, range, 1, 25)).items.length, 0);
    const response = await fetch(base + '/summary' + query, {
      headers: { authorization: 'Bearer ' + token }
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
  });
  it('conta uma sessão mista uma vez, filtra áreas e mantém pulos fora da taxa', async () => {
    const second = await db.subject.create({ data: { focusId: focus, name: 'Outra matéria' } });
    const q = await db.question.create({
      data: { subjectId: second.id, type: 'DISCURSIVE', statement: 'Outra questão?', expectedAnswer: 'Sim' }
    });
    await db.quizSessionQuestion.create({
      data: {
        questionId: q.id,
        sessionId: session,
        position: 1,
        snapshot: { type: 'DISCURSIVE' },
        status: 'SKIPPED',
        skippedAt: new Date(at)
      }
    });
    const data = await stats.snapshot(user);
    assert.equal(summarize(data, range).total.completed, 1);
    for (const subjectId of [subject, second.id])
      assert.equal(summarize(data, { ...range, subjectId }).total.completed, 1);
    const filteredHistory = await stats.history(user, { ...range, subjectId: second.id }, 1, 25);
    assert.equal(filteredHistory.items.find((i) => i.kind === 'quiz')?.quantity, 0);
    const only = summarize(data, { ...range, subjectId: second.id }).total;
    assert.equal(only.skipped, 1);
    assert.equal(accuracy(only), null);
    assert.equal(activity(only), 0);
    assert.equal(summarize(data, { from: '2025-01-02', to: '2025-01-02' }).total.completed, 0);
  });
  it('preserva histórico excluído e resultados sem avaliação', async () => {
    await db.questionAttempt.create({
      data: {
        userId: user,
        questionId: question,
        clientStudyDate: range.to,
        clientCreatedAt: new Date(at),
        isCorrect: false,
        questionSnapshot: { type: 'DISCURSIVE' }
      }
    });
    await db.questionAttempt.create({
      data: {
        userId: user,
        questionId: question,
        clientStudyDate: range.to,
        clientCreatedAt: new Date(at),
        isCorrect: false,
        questionSnapshot: { type: 'MULTIPLE_CHOICE' }
      }
    });
    await db.question.update({
      where: { id: question },
      data: { deletedAt: new Date(), statement: 'Enunciado alterado' }
    });
    const history = await stats.history(user, range, 1, 30);
    assert.equal(history.items.find((item) => item.kind === 'srs')?.title, 'Enunciado histórico?');
    const { areas, total } = summarize(await stats.snapshot(user), { ...range, focusId: focus });
    assert.equal(areas[0]?.mastered, 0);
    assert.equal(total.ungraded, 1);
    assert.equal(total.incorrect, 1);
    assert.equal(total.EASY, 1);
    assert.equal(accuracy(total), 50);
  });
});
