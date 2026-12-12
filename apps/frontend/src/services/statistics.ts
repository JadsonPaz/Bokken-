import {
  civilDay,
  historyPageSchema,
  studySnapshotSchema,
  shiftDay,
  type HistoryItem,
  type StudyArea,
  type StudyBucket,
  type StudyFilter,
  type StudyMetric,
  type StudySnapshot
} from '@bokken/shared';
import { db, type BokkenDatabase } from '../db/index.js';
import { ActiveAccountChangedError } from '../db/contentSync.js';
import { request } from './api.js';

async function account(userId: string, d: BokkenDatabase) {
  const session = await d.session.get('active_session');
  if (session?.userId !== userId) throw new ActiveAccountChangedError();
  return session;
}
export function historyQuery(filter: StudyFilter, page: number) {
  const query = new URLSearchParams({ from: filter.from, to: filter.to, page: String(page), limit: '25' });
  if (filter.focusId) query.set('focusId', filter.focusId);
  if (filter.subjectId) query.set('subjectId', filter.subjectId);
  return query.toString();
}
const historyRequests = new Map<string, Promise<void>>();
export async function fetchHistory(userId: string, filter: StudyFilter, page: number, d = db) {
  const query = historyQuery(filter, page);
  const { token } = await account(userId, d);
  const snapshotAt = (await d.statistics.get(userId))?.snapshot.asOf ?? '';
  if ((await d.studyHistory.get([userId, query]))?.snapshotAt === snapshotAt) return;
  const key = JSON.stringify([d.name, userId, query, snapshotAt]);
  const active = historyRequests.get(key);
  if (active) return active;
  const fetchPage = async () => {
    const data = historyPageSchema.parse(
      await request('/statistics/history?' + query, { cache: 'no-store' }, token)
    );
    if (data.page !== page) throw Error('Página de histórico incompatível.');
    await d.transaction('rw', d.session, d.statistics, d.studyHistory, async () => {
      await account(userId, d);
      if (((await d.statistics.get(userId))?.snapshot.asOf ?? '') === snapshotAt) {
        await d.studyHistory.put({ userId, query, snapshotAt, data });
      }
    });
  };
  const pending = fetchPage().finally(() => historyRequests.delete(key));
  historyRequests.set(key, pending);
  return pending;
}
async function queues(userId: string, d: BokkenDatabase) {
  return Promise.all([
    d.outbox.where('userId').equals(userId).toArray(),
    d.srsEvents.where('userId').equals(userId).toArray()
  ]);
}
export async function refreshStatistics(
  userId: string,
  d = db,
  fetchSnapshot = async (token: string, keys: string[]) =>
    request<StudySnapshot>(
      '/statistics/snapshot',
      { method: 'POST', cache: 'no-store', body: JSON.stringify({ keys }) },
      token
    )
) {
  const { token } = await account(userId, d);
  const [quiz, srs] = await queues(userId, d);
  const checked = [
    ...quiz.filter((e) => e.status !== 'SYNCED').map((e) => 'q:' + e.idempotencyKey),
    ...srs.filter((e) => e.status !== 'SYNCED').map((e) => 's:' + e.eventId)
  ].slice(0, 2000);
  const snapshot = studySnapshotSchema.parse(
    await fetchSnapshot(token, [...new Set(checked.map((key) => key.slice(2)))])
  );
  await d.transaction('rw', [d.session, d.statistics, d.outbox, d.srsEvents], async () => {
    await account(userId, d);
    const previous = await d.statistics.get(userId);
    if (previous && previous.snapshot.asOf > snapshot.asOf) return;
    const [q, s] = await queues(userId, d);
    await d.statistics.put({
      userId,
      snapshot,
      checked,
      quizOrder: q.reduce((m, e) => Math.max(m, e.queueOrder), 0),
      srsOrder: s.reduce((m, e) => Math.max(m, e.queueOrder), 0)
    });
  });
  return snapshot;
}
export async function syncStatistics(userId: string) {
  const snapshot = await refreshStatistics(userId);
  // Cache complete months independently so older history is available across offline filters.
  const totals = new Map<string, number>();
  for (const bucket of snapshot.buckets) {
    if (['started', 'skipped', 'masteredDay', 'learningDay'].includes(bucket.metric)) continue;
    const month = bucket.day.slice(0, 7);
    totals.set(month, (totals.get(month) ?? 0) + bucket.count);
  }
  const { token } = await account(userId, db);
  for (const [month, count] of [...totals].sort(([a], [b]) => b.localeCompare(a))) {
    const query = 'month:' + month;
    const old = await db.studyHistory.get([userId, query]);
    if (old?.data.items.length === count) continue;
    const from = month + '-01';
    const next = new Date(from);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const end = shiftDay(next.toISOString().slice(0,10), -1);
    const today = civilDay(new Date(), snapshot.timezone);
    const to = end < today ? end : today;
    if (to < from) continue;
    const items: HistoryItem[] = [];
    for (let page = 1; ; page++) {
      const response = historyPageSchema.parse(await request(
        '/statistics/history?' + new URLSearchParams({ from, to, page: String(page), limit: '100' }), {}, token));
      if (response.page !== page) throw Error('Página de histórico incompatível.');
      items.push(...response.items);
      if (!response.hasMore) break;
    }
    await db.transaction('rw', db.session, db.statistics, db.studyHistory, async () => {
      await account(userId, db);
      if ((await db.statistics.get(userId))?.snapshot.asOf === snapshot.asOf) {
        await db.studyHistory.put({ userId, query, snapshotAt: snapshot.asOf, data: { items, page: 1, hasMore: false } });
      }
    });
  }
}
export async function readStatistics(userId: string, d = db) {
  return d.transaction(
    'r',
    [
      d.session,
      d.statistics,
      d.outbox,
      d.srsEvents,
      d.questions,
      d.subjects,
      d.foci,
      d.quizSessionQuestions,
      d.changes,
      d.srsCards
    ],
    async () => {
      const { user } = await account(userId, d);
      const cached = await d.statistics.get(userId);
      const source = cached?.snapshot;
      const timezone = source?.timezone ?? user.timezone;
      const areas = new Map<string, StudyArea>((source?.areas ?? []).map((a) => [a.id, a]));
      const foci = new Map(
        (await d.foci.where('userId').equals(userId).toArray()).map((f) => [f.id, f.name])
      );
      for (const s of await d.subjects.where('userId').equals(userId).toArray())
        if (!areas.has(s.id))
          areas.set(s.id, {
            id: s.id,
            name: s.name,
            focusId: s.focusId,
            focusName: foci.get(s.focusId) ?? 'Foco',
            fresh: 0,
            learning: 0,
            mastered: 0,
            pending: 0,
            overdue: 0
          });
      const subjects = new Map(
        (await d.questions.where('userId').equals(userId).toArray()).map((q) => [q.id, q.subjectId])
      );
      const cards = new Map(
        (await d.srsCards.where('userId').equals(userId).toArray()).map((c) => [c.revisionId, c])
      );
      const items = await d.quizSessionQuestions.where('userId').equals(userId).toArray();
      const itemById = new Map(items.map((i) => [i.id, i]));
      const checked = new Set(cached?.checked),
        accepted = new Set(source?.accepted);
      const local: StudyBucket[] = [],
        history: HistoryItem[] = [];
      let uncertain = 0,
        conflicts = 0;
      const include = (id: string, status: string, order: number, watermark: number) => {
        if (status === 'CONFLICT') {
          conflicts++;
          return false;
        }
        if (accepted.has(id)) return false;
        if (!cached || checked.has(id) || order > watermark) return true;
        if (status !== 'SYNCED') uncertain++;
        return false;
      };
      const add = (
        when: string,
        scope: string[],
        metric: StudyMetric,
        item: Omit<HistoryItem, 'day' | 'subjects' | 'at'> | null
      ) => {
        const day = civilDay(new Date(when), timezone);
        local.push({ day, subjects: scope, metric, count: 1 });
        if (item) history.push({ ...item, day, subjects: scope, at: when });
      };
      const [quiz, srs] = await queues(userId, d);
      const manifests = await d.changes.where('userId').equals(userId).filter(c => c.kind === 'quiz').toArray();
      for (const change of manifests) {
        const entries = items.filter(i => i.sessionId === change.id);
        const scope = [...new Set(entries.flatMap(i => subjects.get(i.questionId) ?? []))];
        add(change.localVersion, scope, 'started', null);
      }
      for (const e of srs) {
        if (!include('s:' + e.eventId, e.status, e.queueOrder, cached?.srsOrder ?? 0)) continue;
        const card = cards.get(e.revisionId);
        const subject = card?.subjectId ?? subjects.get(e.questionId);
        add(e.reviewedAt, subject ? [subject] : [], e.rating, {
          id: e.eventId,
          kind: 'srs',
          title: card?.statement ?? 'Flashcard',
          revisionId: e.revisionId,
          result: e.rating,
          quantity: 1
        });
      }
      for (const e of quiz) {
        if (!include('q:' + e.idempotencyKey, e.status, e.queueOrder, cached?.quizOrder ?? 0)) continue;
        const at = new Date(e.createdAt).toISOString();
        if (e.operation === 'COMPLETE_SESSION') {
          const entries = items.filter((i) => i.sessionId === e.sessionId);
          const scope = [...new Set(entries.flatMap((i) => subjects.get(i.questionId) ?? []))];
          add(at, scope, 'completed', {
            id: e.sessionId,
            kind: 'quiz',
            title: 'Quiz concluído',
            result: null,
            quantity: entries.filter((i) => i.status === 'ANSWERED').length,
            revisionId: null
          });
        } else {
          const entry = itemById.get(e.sessionQuestionId);
          const subject = entry && subjects.get(entry.questionId);
          const grade = entry?.attempt ? (entry.attempt.isCorrect ? 'correct' : 'incorrect') : 'ungraded';
          const skip = e.operation === 'SKIP_QUESTION';
          add(
            at,
            subject ? [subject] : [],
            skip ? 'skipped' : grade,
            skip
              ? null
              : {
                  id: e.idempotencyKey,
                  kind: 'answer',
                  title: entry?.snapshot.statement ?? 'Resposta de quiz',
                  result: grade,
                  quantity: 1,
                  revisionId: null
                }
          );
        }
      }
      const snapshot: StudySnapshot = {
        timezone,
        asOf: source?.asOf ?? '',
        areas: [...areas.values()],
        accepted: [],
        buckets: [...(source?.buckets ?? []), ...local]
      };
      return { snapshot, local, history, uncertain, conflicts };
    }
  );
}
