import type { SrsReviewSubmission, SrsCard, SrsCorrectionPackageDto, SrsProgressState, SrsRating } from '@bokken/shared';
import type { LocalOutboxStatus } from './types.js';

export type Card = Omit<SrsCard, 'progress' | 'status'> & { userId: string };
export type PreparedPackage = { data: SrsCorrectionPackageDto; digest: string; storedAt: number; userId: string; revisionId: string };
export type ReviewEvent = SrsReviewSubmission & { userId: string; queueOrder: number; status: LocalOutboxStatus; attempts: number; lastError: string | null };
export type ReviewProgress = { userId: string; questionId: string; revisionId: string; state: SrsProgressState; confirmed: boolean; updatedAt: number };
export type ReviewSession = { userId: string; cards: Card[]; ratings: SrsRating[] };
