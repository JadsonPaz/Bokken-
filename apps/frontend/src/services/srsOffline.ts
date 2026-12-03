import Dexie from 'dexie';
import { serializeRevision, scheduleSrsReview, srsCorrectionPackageDtoSchema, type SrsRating, type SrsCard } from '@bokken/shared';
import { db } from '../db/index.js';
import type { Card, PreparedPackage } from '../db/srsTypes.js';
import { ActiveAccountChangedError } from '../db/contentSync.js';
import { ApiError } from './api.js';
import { srsApi } from './srsApi.js';

export async function activeSession(userId: string) {
  const session = await db.session.get('active_session');
  if (!session || session.userId !== userId) throw new ActiveAccountChangedError();
  return session;
}

const packageError = 'Prepare este cartão novamente enquanto houver conexão.';
async function digest(text: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

function matchPackage(card: Card, input: unknown) {
  const parsed = srsCorrectionPackageDtoSchema.safeParse(input);
  if (!parsed.success) throw Error(packageError);
  const p = parsed.data;
  const presented = p.presentation.options.map(o => o.orderIndex);
  const answers = p.correction.options.map(o => o.orderIndex);
  if (p.userId !== card.userId || p.questionId !== card.questionId || p.revisionId !== card.revisionId ||
      p.revision !== card.revision || p.contentHash !== card.contentHash || p.questionType !== card.type ||
      p.presentation.type !== card.type || p.presentation.statement !== card.statement ||
      card.options.length !== presented.length || card.options.some((o,i) => o.text !== p.presentation.options[i]?.text || o.orderIndex !== presented[i]) ||
      new Set(presented).size !== presented.length || new Set(answers).size !== answers.length ||
      answers.length !== presented.length || answers.some(i => !presented.includes(i)) ||
      (p.questionType === 'DISCURSIVE' ? !p.correction.expectedAnswer?.trim() : p.correction.options.filter(o => o.isCorrect).length !== 1)) throw Error(packageError);
  return p;
}

export async function revealCard(card: Card) {
  await activeSession(card.userId);
  const row = await db.srsPackages.get([card.userId, card.revisionId]);
  const data = matchPackage(card, row?.data);
  if (!row || await digest(JSON.stringify(data)) !== row.digest) throw Error(packageError);
  await activeSession(card.userId);
  return data;
}

async function exclusive<T>(userId: string, action: () => Promise<T>) {
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request('bokken-srs-' + userId, action);
  return action();
}

export function prepareCards(userId: string) {
  return exclusive(userId, async () => {
    const cards: Card[] = [];
    const packages: PreparedPackage[] = [];
    const states = new Map<string, SrsCard['progress']>();
    let page = 1;
    let total: number;
    do {
      const result = await srsApi.cards((await activeSession(userId)).token, page);
      if (result.page !== page || (page > 1 && result.total !== total!)) throw Error('O catálogo mudou. Repita a preparação.');
      total = result.total;
      const items = result.items.map(({ progress, status: _status, ...fields }) => {
        if (states.has(fields.revisionId) || (progress && (progress.questionId !== fields.questionId || progress.revisionId !== fields.revisionId))) throw Error('Catálogo incompatível.');
        states.set(fields.revisionId, progress);
        return { ...fields, userId };
      });
      if (items.length) {
        const batch = await srsApi.packages((await activeSession(userId)).token, items.map(({ questionId, revisionId }) => ({ questionId, revisionId })));
        if (batch.length !== items.length) throw Error(packageError);
        const byId = new Map(batch.map(p => [p.revisionId, p]));
        for (const card of items) {
          const data = matchPackage(card, byId.get(card.revisionId));
          const { presentation, correction } = data;
          const current = await digest(serializeRevision({ presentation, correction }));
          if (current !== data.contentHash) {
            const legacy = await digest(serializeRevision(presentation, true) + '\n' + serializeRevision(correction, true));
            if (legacy !== data.contentHash) throw Error(packageError);
          }
          packages.push({ userId, revisionId: card.revisionId, data, digest: await digest(JSON.stringify(data)), storedAt: Date.now() });
        }
      }
      cards.push(...items);
      if (page >= result.totalPages) break;
      page++;
    } while (true);
    if (cards.length !== total || new Set(cards.map(c => c.questionId)).size !== total) throw Error('O catálogo mudou. Repita a preparação.');
    await db.transaction('rw', [db.session, db.srsCards, db.srsPackages, db.srsProgress], async () => {
      await activeSession(userId);
      await db.srsCards.where('userId').equals(userId).delete();
      await db.srsCards.bulkPut(cards);
      await db.srsPackages.bulkPut(packages);
      for (const card of cards) {
        const state = states.get(card.revisionId);
        const local = await db.srsProgress.get([userId, card.revisionId]);
        if (state && (!local || (local.confirmed && Date.parse(state.updatedAt) >= local.updatedAt))) {
          await db.srsProgress.put({ userId, revisionId: card.revisionId, questionId: card.questionId, state, confirmed: true, updatedAt: Date.parse(state.updatedAt) });
        }
      }
    });
  });
}

export async function startSession(userId: string, cards: Card[]) {
  if (!cards.length || cards.some(c => c.userId !== userId)) throw Error('Seleção de cartões inválida.');
  await db.transaction('rw', db.session, db.srsSessions, async () => {
    await activeSession(userId);
    await db.srsSessions.add({ userId, cards, ratings: [] });
  });
}

export async function rateCard(card: Card, rating: SrsRating) {
  const { userId, questionId, revisionId } = card;
  await db.transaction('rw', [db.session, db.srsPackages, db.srsProgress, db.srsEvents, db.srsSessions], async () => {
    await activeSession(userId);
    const session = await db.srsSessions.get(userId);
    if (session?.cards[session.ratings.length]?.revisionId !== revisionId || !session) throw Error('O cartão da sessão mudou.');
    const row = await db.srsPackages.get([userId, revisionId]);
    const data = matchPackage(card, row?.data);
    if (!row || await Dexie.waitFor(digest(JSON.stringify(data))) !== row.digest) throw Error(packageError);
    const prior = await db.srsProgress.get([userId, revisionId]);
    const now = new Date();
    const last = await db.srsEvents.where('[userId+queueOrder]').between([userId, Dexie.minKey], [userId, Dexie.maxKey]).last();
    await db.srsEvents.add({ userId, questionId, revisionId, eventId: crypto.randomUUID(), reviewedAt: now.toISOString(), rating,
      queueOrder: (last?.queueOrder ?? 0) + 1, attempts: 0, status: 'PENDING_SYNC', lastError: null });
    await db.srsProgress.put({ userId, questionId, revisionId, state: scheduleSrsReview(prior?.state ?? null, rating, now), confirmed: false, updatedAt: now.getTime() });
    await db.srsSessions.update(userId, { ratings: [...session.ratings, rating] });
  });
}

export function pushSrs(userId: string) {
  return exclusive(userId, async () => {
    const events = (await db.srsEvents.where('userId').equals(userId).toArray()).filter(e => e.status !== 'SYNCED').sort((a,b) => a.queueOrder - b.queueOrder);
    const blocked = new Set<string>();
    for (const event of events) {
      const { eventId, revisionId, questionId, rating, reviewedAt } = event;
      if (event.status === 'CONFLICT') blocked.add(revisionId);
      if (blocked.has(revisionId)) continue;
      const { token } = await activeSession(userId);
      const key: [string, string] = [userId, eventId];
      await db.srsEvents.update(key, { status: 'PROCESSING', attempts: event.attempts + 1 });
      try {
        await activeSession(userId);
        const official = await srsApi.review(token, { eventId, revisionId, questionId, rating, reviewedAt });
        await db.transaction('rw', db.session, db.srsEvents, db.srsProgress, async () => {
          await activeSession(userId);
          await db.srsEvents.update(key, { status: 'SYNCED', lastError: null });
          const remaining = (await db.srsEvents.where('[userId+revisionId]').equals([userId, revisionId]).toArray())
            .filter(e => e.status !== 'SYNCED').sort((a,b) => a.queueOrder - b.queueOrder);
          const state = remaining.reduce<import('@bokken/shared').SrsProgressState>((base, e) =>
            scheduleSrsReview(base, e.rating, new Date(e.reviewedAt)), official);
          await db.srsProgress.put({ userId, revisionId, questionId, state, confirmed: remaining.length === 0, updatedAt: Date.parse(official.updatedAt) });
        });
      } catch (error) {
        if (error instanceof ActiveAccountChangedError) throw error;
        const conflict = error instanceof ApiError && [400, 404, 409].includes(error.status);
        await db.srsEvents.update(key, { status: conflict ? 'CONFLICT' : 'PENDING_SYNC', lastError: error instanceof Error ? error.message : 'Erro de envio.' });
        if (!conflict) throw error;
        blocked.add(revisionId);
      }
    }
    if (blocked.size) throw Error('Há revisões em conflito. O histórico local foi preservado.');
  });
}
