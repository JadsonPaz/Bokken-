import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  activity,
  accuracy,
  civilDay,
  emptyCounts,
  regularity,
  shiftDay,
  summarize,
  type StudySnapshot
} from '@bokken/shared';
import { BokkenDatabase } from '../db/index.js';
import { readStatistics, refreshStatistics } from '../services/statistics.js';

it('calendário civil, virada do ano, atividade mista e sequência com quebra e retomada', () => {
  assert.equal(civilDay(new Date('2025-01-01T02:59:59Z'), 'America/Fortaleza'), '2024-12-31');
  assert.equal(shiftDay('2024-02-29', 1), '2024-03-01');
  const d = emptyCounts();
  d.GOOD = 2;
  d.correct = 1;
  d.incorrect = 1;
  d.completed = 1;
  assert.equal(activity(d), 4);
  assert.equal(accuracy(d), 50);
  const daily = {
    '2024-12-30': d,
    '2024-12-31': d,
    '2025-01-01': d,
    '2025-01-04': d,
    '2025-01-03': emptyCounts()
  };
  assert.equal(regularity({}, '2024-12-30').current, 0);
  assert.equal(regularity({ '2024-12-30': d }, '2024-12-30').current, 1);
  assert.deepEqual(regularity(daily, '2025-01-05'), { current: 1, best: 3, active: 4, week: 4, month: 2 });
  assert.equal(regularity(daily, '2025-01-06').current, 0);
});
it('Dexie v6 retém resumo, calendário e fila após reload e reconcilia recibo perdido sem somar duas vezes', async (t) => {
  const db = new BokkenDatabase('statistics-' + crypto.randomUUID());
  t.after(() => db.delete());
  const uid = crypto.randomUUID(),
    event = crypto.randomUUID(),
    subject = crypto.randomUUID(),
    key = crypto.randomUUID();
  const at = '2025-01-01T02:00:00Z',
    day = '2024-12-31',
    filter = { from: day, to: day };
  const session = {
    key: 'active_session' as const,
    userId: uid,
    token: 'fixture',
    savedAt: 0,
    user: { id: uid, name: 'A', email: 'a@example.invalid', timezone: 'America/Fortaleza', createdAt: at }
  };
  await db.session.put(session);
  const initial: StudySnapshot = {
    timezone: session.user.timezone,
    asOf: at,
    areas: [],
    accepted: [],
    buckets: []
  };
  await refreshStatistics(uid, db, async () => initial);
  await db.srsEvents.add({
    userId: uid,
    questionId: key,
    revisionId: key,
    eventId: event,
    rating: 'GOOD',
    reviewedAt: at,
    status: 'PROCESSING',
    queueOrder: 1,
    attempts: 1,
    lastError: null
  });
  await db.outbox.add({
    id: key,
    idempotencyKey: key,
    userId: uid,
    status: 'PENDING_SYNC',
    operation: 'ANSWER_QUESTION',
    answer: { type: 'DISCURSIVE', assessment: 'CORRECT', timeSpentSeconds: 0 },
    sessionQuestionId: event,
    sessionId: event,
    queueOrder: 1,
    createdAt: Date.parse(at),
    updatedAt: 0,
    attemptCount: 0,
    lastError: null,
    syncedAt: null
  } as import('../db/types.js').LocalOutboxOperation);
  db.close();
  await db.open();
  const before = await readStatistics(uid, db);
  assert.equal(before.local.length, 2);
  assert.equal(before.history.length, 2);
  assert.equal(summarize(before.snapshot, filter).total.ungraded, 1);
  const buckets: StudySnapshot['buckets'] = [
    { day, subjects: [subject], metric: 'GOOD', count: 1 },
    { day, subjects: [subject], metric: 'correct', count: 1 }
  ];
  await refreshStatistics(uid, db, async (_, keys) => {
    assert.deepEqual(new Set(keys), new Set([key, event]));
    return { ...initial, buckets, accepted: ['q:' + key, 's:' + event] };
  });
  const after = await readStatistics(uid, db);
  assert.equal(after.local.length, 0);
  assert.equal(activity(summarize(after.snapshot, filter).total), 2);
  assert.equal(summarize(after.snapshot, filter).total.correct, 1);
  await db.session.put({ ...session, userId: 'another' });
  await assert.rejects(readStatistics(uid, db));
  assert.equal((await readStatistics('another', db)).snapshot.buckets.length, 0);
});

it('migra a fila SRS v5 e mantém o cache oficial intacto se o contrato de rede falhar', async (t) => {
  const name = 'statistics-v5-' + crypto.randomUUID();
  const userId = crypto.randomUUID(),
    eventId = crypto.randomUUID(),
    at = new Date().toISOString();
  const prior = new Dexie(name);
  prior
    .version(5)
    .stores({
      session: 'key, userId',
      srsEvents: '&[userId+eventId], userId, [userId+queueOrder], [userId+revisionId]'
    });
  await prior
    .table('session')
    .put({ key: 'active_session', userId, token: 'fixture', user: { id: userId, timezone: 'UTC' } });
  await prior
    .table('srsEvents')
    .put({ userId, eventId, status: 'PENDING_SYNC', queueOrder: 1, reviewedAt: at });
  prior.close();
  const db = new BokkenDatabase(name);
  t.after(() => db.delete());
  await db.open();
  assert.equal(db.verno, 6);
  assert.equal((await db.srsEvents.get([userId, eventId]))?.status, 'PENDING_SYNC');
  const snapshot = { timezone: 'UTC', asOf: at, accepted: [], areas: [], buckets: [] };
  await refreshStatistics(userId, db, async () => snapshot);
  await assert.rejects(refreshStatistics(userId, db, async () => ({ ...snapshot, asOf: 'data inválida' })));
  assert.deepEqual((await db.statistics.get(userId))?.snapshot, snapshot);
});
