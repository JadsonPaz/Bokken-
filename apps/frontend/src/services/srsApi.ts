import {
  srsCardsPageSchema, srsCorrectionPackageDtoSchema, srsReviewEventDtoSchema, srsProgressDtoSchema,
  type SrsReviewSubmission
} from '@bokken/shared';
import { request } from './api.js';

export const srsApi = {
  async cards(token: string, page: number) {
    return srsCardsPageSchema.parse(await request('/srs/cards?status=ALL&limit=100&page=' + page, { cache: 'no-store' }, token));
  },
  async packages(token: string, items: { questionId: string; revisionId: string }[]) {
    const result = await request<{ packages: unknown }>('/srs/correction-packages', {
      method: 'POST', cache: 'no-store', body: JSON.stringify({ items })
    }, token);
    return srsCorrectionPackageDtoSchema.array().parse(result.packages);
  },
  async review(token: string, input: SrsReviewSubmission) {
    const result = await request<{ event: unknown; progress: unknown }>('/srs/reviews', {
      method: 'POST', cache: 'no-store', body: JSON.stringify(input)
    }, token);
    const event = srsReviewEventDtoSchema.parse(result.event);
    if (event.id !== input.eventId || event.questionId !== input.questionId || event.revisionId !== input.revisionId ||
        event.rating !== input.rating || Date.parse(event.reviewedAt) !== Date.parse(input.reviewedAt)) throw Error('Confirmação incompatível.');
    // The POST receipt is immutable. A replay can return an older projection.
    const current = await request<{ progress: unknown }>('/srs/questions/' + input.questionId + '/progress?revisionId=' + input.revisionId, { cache: 'no-store' }, token);
    const progress = srsProgressDtoSchema.parse(current.progress);
    if (progress.questionId !== input.questionId || progress.revisionId !== input.revisionId) throw Error('Progresso incompatível.');
    return progress;
  }
};
