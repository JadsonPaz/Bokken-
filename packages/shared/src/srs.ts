import { SRS_CONFIG } from './constants/index.js';

export type SrsRating = 'AGAIN' | 'HARD' | 'GOOD' | 'EASY';

export interface SrsProgressState {
  repetitions: number;
  consecutiveCorrect: number;
  totalAttempts: number;
  totalCorrect: number;
  totalIncorrect: number;
  priorityScore: number;
  lastAttemptAt: string | null;
  nextReviewAt: string | null;
}

export interface SrsReviewResult extends SrsProgressState {
  intervalDays: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Pure, deterministic scheduler. `reviewedAt` must be supplied by the caller. */
export function scheduleSrsReview(
  current: SrsProgressState | null,
  rating: SrsRating,
  reviewedAt: Date,
): SrsReviewResult {
  if (Number.isNaN(reviewedAt.getTime())) throw new RangeError('Horário de revisão inválido.');
  const prior = current ?? {
    repetitions: 0, consecutiveCorrect: 0, totalAttempts: 0, totalCorrect: 0,
    totalIncorrect: 0, priorityScore: SRS_CONFIG.NEW_QUESTION_PRIORITY,
    lastAttemptAt: null, nextReviewAt: null
  };
  const intervals = SRS_CONFIG.INTERVAL_STEPS_DAYS;
  const countsAsCorrect = rating !== 'AGAIN';
  // Repetitions count successful retrievals; AGAIN regresses one stage.
  const repetitions = countsAsCorrect
    ? prior.repetitions + 1
    : Math.max(0, prior.repetitions - 1);
  const stage = Math.max(0, repetitions - 1);
  let intervalIndex = rating === 'AGAIN' ? 0
    : rating === 'HARD' ? Math.max(0, stage - 1)
      : rating === 'GOOD' ? stage
        : stage + 1;
  intervalIndex = Math.max(0, Math.min(intervals.length - 1, intervalIndex));
  const intervalDays = intervals[intervalIndex]!;
  const errorRatio = (prior.totalIncorrect + (countsAsCorrect ? 0 : 1)) / (prior.totalAttempts + 1);
  const elapsedDays = prior.lastAttemptAt
    ? Math.max(0, (reviewedAt.getTime() - Date.parse(prior.lastAttemptAt)) / DAY_MS)
    : 0;
  // HARD increases urgency; EASY reduces it. Reuse ERROR_WEIGHT as the scale.
  const ratingAdjustment = rating === 'HARD' ? SRS_CONFIG.ERROR_WEIGHT * 0.2
    : rating === 'EASY' ? -SRS_CONFIG.ERROR_WEIGHT * 0.2 : 0;
  const priorityScore = Math.max(SRS_CONFIG.MIN_PRIORITY_SCORE, Math.min(
    SRS_CONFIG.MAX_PRIORITY_SCORE,
    (rating === 'AGAIN' ? SRS_CONFIG.MIN_PRIORITY_SCORE : 1) +
      errorRatio * SRS_CONFIG.ERROR_WEIGHT + elapsedDays * SRS_CONFIG.DAYS_INACTIVE_WEIGHT + ratingAdjustment
  ));
  const nextReviewAt = new Date(reviewedAt.getTime() + intervalDays * DAY_MS);
  return {
    repetitions,
    consecutiveCorrect: countsAsCorrect ? prior.consecutiveCorrect + 1 : 0,
    totalAttempts: prior.totalAttempts + 1,
    totalCorrect: prior.totalCorrect + (countsAsCorrect ? 1 : 0),
    totalIncorrect: prior.totalIncorrect + (countsAsCorrect ? 0 : 1),
    priorityScore,
    lastAttemptAt: reviewedAt.toISOString(),
    nextReviewAt: nextReviewAt.toISOString(),
    intervalDays
  };
}

export function isSrsMastered(progress: Pick<SrsProgressState, 'consecutiveCorrect' | 'repetitions'>): boolean {
  return progress.consecutiveCorrect >= 3 && progress.repetitions >= 3;
}

