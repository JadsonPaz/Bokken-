/** Available today (UTC) once due; overdue from the next UTC midnight. */
export function srsCardStatus(progress: { nextReviewAt: string | null } | null, now = Date.now()) {
  if (!progress) return 'NEW';
  const due = progress.nextReviewAt && Date.parse(progress.nextReviewAt);
  if (typeof due !== 'number' || due > now) return 'SCHEDULED';
  return due < Math.floor(now / 86400000) * 86400000 ? 'OVERDUE' : 'PENDING';
}
