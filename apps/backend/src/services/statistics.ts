import { Prisma, PrismaClient } from '../generated/prisma/client.js';
import {
  accuracy,
  answers,
  reviews,
  civilDay,
  emptyCounts,
  shiftDay,
  regularity,
  summarize,
  type StudyBucket,
  type StudyArea,
  type StudyFilter,
  type StudySnapshot,
  type HistoryItem
} from '@bokken/shared';
import { prisma } from '../db/prisma.js';

type Tx = Prisma.TransactionClient;
const localDay = (column: Prisma.Sql, tz: string) =>
  Prisma.sql`to_char((${column} AT TIME ZONE 'UTC') AT TIME ZONE ${tz}, 'YYYY-MM-DD')`;
const answerMetric = Prisma.sql`CASE WHEN a."selectedOptionId" IS NULL AND a."discursiveAssessment" IS NULL
  AND coalesce(a."questionSnapshot"->>'type','UNKNOWN')<>'MULTIPLE_CHOICE' THEN 'ungraded'
  WHEN a."isCorrect" THEN 'correct' ELSE 'incorrect' END`;
function sessionScopes() {
  return Prisma.sql`ARRAY(SELECT DISTINCT q."subjectId" FROM quiz_session_questions i
    JOIN questions q ON q.id=i."questionId" WHERE i."sessionId"=s.id ORDER BY q."subjectId")`;
}
async function studyBuckets(tx: Tx, user: string, tz: string) {
  return tx.$queryRaw<StudyBucket[]>`
    WITH review AS (
      SELECT e.*, q."subjectId", ${localDay(Prisma.sql`e."reviewedAt"`, tz)} AS day
      FROM srs_review_events e JOIN questions q ON q.id=e."questionId" WHERE e."userId"=${user}::uuid
    ), last_review AS (
      SELECT DISTINCT ON (day,"revisionId") day,"revisionId","subjectId",(result->>'mastered')::boolean AS mastered
      FROM review ORDER BY day,"revisionId","reviewedAt" DESC,"sequence" DESC
    ), transitions AS (
      SELECT *,lag(mastered) OVER (PARTITION BY "revisionId" ORDER BY day) AS prior FROM last_review
    ), facts(day,subjects,metric) AS (
      SELECT a."clientStudyDate", ARRAY[q."subjectId"], ${answerMetric}
      FROM question_attempts a JOIN questions q ON q.id=a."questionId" WHERE a."userId"=${user}::uuid
      UNION ALL SELECT day,ARRAY["subjectId"],rating FROM review
      UNION ALL SELECT ${localDay(Prisma.sql`v.at`, tz)},${sessionScopes()},v.metric
      FROM quiz_sessions s CROSS JOIN LATERAL (VALUES(s."startedAt",'started'),(s."finishedAt",'completed')) v(at,metric)
      WHERE s."userId"=${user}::uuid AND v.at IS NOT NULL
      UNION ALL SELECT ${localDay(Prisma.sql`i."skippedAt"`, tz)}, ARRAY[q."subjectId"],'skipped'
      FROM quiz_session_questions i JOIN quiz_sessions s ON s.id=i."sessionId" JOIN questions q ON q.id=i."questionId"
      WHERE s."userId"=${user}::uuid AND i."skippedAt" IS NOT NULL
    ) SELECT day, subjects, metric, count(*)::int AS count FROM facts GROUP BY day,subjects,metric
    UNION ALL SELECT day,ARRAY["subjectId"],'masteredDay',sum(mastered::int-coalesce(prior::int,0))::int FROM transitions GROUP BY day,"subjectId"
    UNION ALL SELECT day,ARRAY["subjectId"],'learningDay',sum((NOT mastered)::int-coalesce((NOT prior)::int,0))::int FROM transitions GROUP BY day,"subjectId"`;
}
async function areas(tx: Tx, user: string) {
  return tx.$queryRaw<StudyArea[]>`SELECT sub.id, sub.name, f.id AS "focusId", f.name AS "focusName",
    count(r.id) FILTER(WHERE p.id IS NULL)::int AS fresh,
    count(p.id) FILTER(WHERE p.repetitions>=3 AND p."consecutiveCorrect">=3)::int AS mastered,
    count(p.id) FILTER(WHERE p.repetitions<3 OR p."consecutiveCorrect"<3)::int AS learning,
    count(p.id) FILTER(WHERE p."nextReviewAt" BETWEEN date_trunc('day',now() AT TIME ZONE 'UTC') AND (now() AT TIME ZONE 'UTC'))::int AS pending,
    count(p.id) FILTER(WHERE p."nextReviewAt"<date_trunc('day',now() AT TIME ZONE 'UTC'))::int AS overdue
    FROM subjects sub JOIN foci f ON f.id=sub."focusId"
    LEFT JOIN questions q ON q."subjectId"=sub.id AND q."deletedAt" IS NULL AND sub."deletedAt" IS NULL AND f."deletedAt" IS NULL
    LEFT JOIN LATERAL (SELECT id FROM question_revisions WHERE "questionId"=q.id ORDER BY revision DESC LIMIT 1) r ON true
    LEFT JOIN question_srs_progress p ON p."revisionId"=r.id AND p."userId"=${user}::uuid
    WHERE f."userId"=${user}::uuid GROUP BY sub.id,f.id ORDER BY f.name,sub.name`;
}
export class StatisticsService {
  constructor(private db: PrismaClient = prisma) {}
  snapshot(user: string, keys: string[] = []): Promise<StudySnapshot> {
    return this.db.$transaction(
      async (tx) => {
        const [account] = await tx.$queryRaw<
          { timezone: string; asOf: Date }[]
        >`SELECT timezone, transaction_timestamp() AS "asOf" FROM users WHERE id=${user}::uuid`;
        if (!account) throw new Error('Conta indisponível.');
        const { timezone, asOf } = account;
        const accepted = keys.length
          ? await tx.$queryRaw<{ id: string }[]>`
        SELECT 's:' || id::text AS id FROM srs_review_events WHERE "userId"=${user}::uuid AND id=ANY(${keys}::uuid[])
        UNION SELECT 'q:' || "idempotencyKey"::text FROM quiz_operation_receipts WHERE "userId"=${user}::uuid AND "idempotencyKey"=ANY(${keys}::uuid[])
        UNION SELECT 'q:' || "idempotencyKey"::text FROM question_attempts WHERE "userId"=${user}::uuid AND "idempotencyKey"=ANY(${keys}::uuid[])`
          : [];
        return {
          timezone,
          asOf: asOf.toISOString(),
          areas: await areas(tx, user),
          buckets: await studyBuckets(tx, user, timezone),
          accepted: accepted.map((r) => r.id)
        };
      },
      { isolationLevel: 'RepeatableRead', timeout: 30000 }
    );
  }
  async report(user: string, kind: string, filter: StudyFilter) {
    const data = await this.snapshot(user);
    const today = civilDay(new Date(), data.timezone);
    const result = summarize(data, filter);
    if (kind === 'streaks')
      return regularity(summarize(data, { ...filter, from: '0001-01-01', to: today }).daily, today);
    if (kind === 'evolution') {
      const baseline = summarize(data, {
        ...filter,
        from: '0001-01-01',
        to: shiftDay(filter.from, -1)
      }).total;
      let mastered = baseline.masteredDay,
        learning = baseline.learningDay;
      const series = [];
      for (let day = filter.from; day <= filter.to; day = shiftDay(day, 1)) {
        const counts = result.daily[day] ?? emptyCounts();
        mastered += counts.masteredDay;
        learning += counts.learningDay;
        series.push({ day, counts, mastered, learning });
      }
      return series;
    }
    if (kind === 'subjects' || kind === 'foci') {
      const ids = new Set(result.areas.map((a) => (kind === 'subjects' ? a.id : a.focusId)));
      return [...ids].map((id) => ({
        id,
        ...summarize(data, { ...filter, ...(kind === 'subjects' ? { subjectId: id } : { focusId: id }) })
      }));
    }
    if (kind === 'summary') {
      const inventory = { fresh: 0, learning: 0, mastered: 0, pending: 0, overdue: 0 };
      for (const area of result.areas) {
        for (const key of Object.keys(inventory) as (keyof typeof inventory)[]) inventory[key] += area[key];
      }
      return {
        total: result.total,
        answered: answers(result.total),
        accuracy: accuracy(result.total),
        reviews: reviews(result.total),
        inventory,
        asOf: data.asOf
      };
    }
    return result.daily;
  }
  async history(user: string, filter: StudyFilter, page: number, limit: number) {
    const { timezone } = await this.db.user.findUniqueOrThrow({
      where: { id: user },
      select: { timezone: true }
    });
    const items = await this.db.$queryRaw<HistoryItem[]>`
      WITH timeline(id,kind,at,day,subjects,title,"revisionId",result,quantity) AS (
        SELECT s.id,'quiz',s."finishedAt",${localDay(Prisma.sql`s."finishedAt"`, timezone)},${sessionScopes()},'Quiz concluído',null::uuid,
          concat(grades.correct,' acertos · ',grades.incorrect,' erros · ',grades.ungraded,' sem avaliação'),grades.quantity
        FROM quiz_sessions s CROSS JOIN LATERAL (
          SELECT count(*)::int AS quantity,count(*) FILTER(WHERE grade='correct') AS correct,
            count(*) FILTER(WHERE grade='incorrect') AS incorrect,count(*) FILTER(WHERE grade='ungraded') AS ungraded
          FROM (SELECT ${answerMetric} AS grade FROM question_attempts a JOIN questions q ON q.id=a."questionId"
                WHERE a."quizSessionId"=s.id AND a."userId"=s."userId"
                ${filter.subjectId ? Prisma.sql`AND q."subjectId"=${filter.subjectId}::uuid` : Prisma.empty}
                ${filter.focusId ? Prisma.sql`AND EXISTS (SELECT 1 FROM subjects sub WHERE sub.id=q."subjectId" AND sub."focusId"=${filter.focusId}::uuid)` : Prisma.empty}) g
        ) grades WHERE s."userId"=${user}::uuid AND s."finishedAt" IS NOT NULL
        UNION ALL SELECT e.id,'srs',e."reviewedAt",${localDay(Prisma.sql`e."reviewedAt"`, timezone)},ARRAY[q."subjectId"],r.presentation->>'statement',r.id,e.rating,1
        FROM srs_review_events e JOIN question_revisions r ON r.id=e."revisionId" JOIN questions q ON q.id=e."questionId" WHERE e."userId"=${user}::uuid
        UNION ALL SELECT coalesce(a."idempotencyKey",a.id),'answer',a."clientCreatedAt",a."clientStudyDate",ARRAY[q."subjectId"],coalesce(a."statementSnapshot",a."questionSnapshot"->>'statement','Resposta de quiz'),null::uuid,${answerMetric},1
        FROM question_attempts a JOIN questions q ON q.id=a."questionId" WHERE a."userId"=${user}::uuid
      ) SELECT id,kind,to_char(at,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at,day,subjects,title,"revisionId",result,quantity FROM timeline h
      WHERE day BETWEEN ${filter.from} AND ${filter.to}
      ${filter.subjectId ? Prisma.sql`AND ${filter.subjectId}::uuid=ANY(subjects)` : Prisma.empty}
      ${filter.focusId ? Prisma.sql`AND EXISTS(SELECT 1 FROM subjects sub WHERE sub.id=ANY(subjects) AND sub."focusId"=${filter.focusId}::uuid ${filter.subjectId ? Prisma.sql`AND sub.id=${filter.subjectId}::uuid` : Prisma.empty})` : Prisma.empty}
      ORDER BY h.at DESC,kind,id LIMIT ${limit + 1} OFFSET ${(page - 1) * limit}`;
    return { items: items.slice(0, limit), hasMore: items.length > limit, page };
  }
}
