import { z } from 'zod';

export const studyMetrics = [
  'started',
  'completed',
  'correct',
  'incorrect',
  'ungraded',
  'skipped',
  'AGAIN',
  'HARD',
  'GOOD',
  'EASY',
  'masteredDay',
  'learningDay'
] as const;
export type StudyMetric = (typeof studyMetrics)[number];
export type Counts = Record<StudyMetric, number>;
const nonnegative = z.number().int().nonnegative();
const bucketSchema = z.object({
  day: z.iso.date(),
  subjects: z.array(z.uuid()),
  metric: z.enum(studyMetrics),
  count: z.number().int()
});
const areaSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  focusId: z.uuid(),
  focusName: z.string(),
  fresh: nonnegative,
  mastered: nonnegative,
  learning: nonnegative,
  pending: nonnegative,
  overdue: nonnegative
});
export const studySnapshotSchema = z.object({
  timezone: z.string(),
  asOf: z.iso.datetime(),
  areas: z.array(areaSchema),
  buckets: z.array(bucketSchema),
  accepted: z.array(z.string().regex(/^[qs]:[0-9a-f-]{36}$/i))
});
export type StudyBucket = z.infer<typeof bucketSchema>;
export type StudyArea = z.infer<typeof areaSchema>;
export type StudySnapshot = z.infer<typeof studySnapshotSchema>;
export interface StudyFilter {
  from: string;
  to: string;
  focusId?: string;
  subjectId?: string;
}
const historyItemSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['quiz', 'answer', 'srs']),
  at: z.iso.datetime(),
  day: z.iso.date(),
  subjects: z.array(z.uuid()),
  title: z.string(),
  revisionId: z.uuid().nullable(),
  result: z.string().nullable(),
  quantity: nonnegative
});
export const historyPageSchema = z.object({
  items: z.array(historyItemSchema),
  hasMore: z.boolean(),
  page: z.number().int().positive()
});
export type HistoryItem = z.infer<typeof historyItemSchema>;
export type HistoryPage = z.infer<typeof historyPageSchema>;
export const emptyCounts = (): Counts => Object.fromEntries(studyMetrics.map((key) => [key, 0])) as Counts;
export function civilDay(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  return ['year', 'month', 'day'].map((k) => parts.find((p) => p.type === k)!.value).join('-');
}
export function shiftDay(day: string, offset: number) {
  const date = new Date(day + 'T12:00:00Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}
export function answers(c: Counts) {
  return c.correct + c.incorrect + c.ungraded;
}
export function reviews(c: Counts) {
  return c.AGAIN + c.HARD + c.GOOD + c.EASY;
}
export function activity(c: Counts) {
  return answers(c) + reviews(c);
}
export function accuracy(c: Counts) {
  return c.correct + c.incorrect ? (100 * c.correct) / (c.correct + c.incorrect) : null;
}
export function selectedAreas(areas: StudyArea[], filter: Pick<StudyFilter, 'subjectId' | 'focusId'>) {
  return areas.filter(
    (a) =>
      (!filter.focusId || a.focusId === filter.focusId) && (!filter.subjectId || a.id === filter.subjectId)
  );
}
export function summarize(snapshot: StudySnapshot, filter: StudyFilter) {
  const areas = selectedAreas(snapshot.areas, filter);
  const ids = new Set(areas.map((a) => a.id));
  const total = emptyCounts(),
    daily: Record<string, Counts> = {};
  for (const row of snapshot.buckets) {
    if (row.day < filter.from || row.day > filter.to) continue;
    if ((filter.subjectId || filter.focusId) && !row.subjects.some((id) => ids.has(id))) continue;
    (daily[row.day] ??= emptyCounts())[row.metric] += row.count;
    total[row.metric] += row.count;
  }
  return { total, daily, areas };
}
export function regularity(daily: Record<string, Counts>, today: string) {
  const days = Object.keys(daily)
    .filter((day) => day <= today && activity(daily[day]!) > 0)
    .sort();
  let best = 0,
    run = 0,
    previous = '';
  for (const day of days) {
    run = previous && shiftDay(previous, 1) === day ? run + 1 : 1;
    best = Math.max(run, best);
    previous = day;
  }
  const weekday = new Date(today + 'T12:00:00Z').getUTCDay();
  const monday = shiftDay(today, -((weekday + 6) % 7));
  return {
    current: previous >= shiftDay(today, -1) ? run : 0,
    best,
    active: days.length,
    week: days.filter((day) => day >= monday).length,
    month: days.filter((day) => day.slice(0, 7) === today.slice(0, 7)).length
  };
}
