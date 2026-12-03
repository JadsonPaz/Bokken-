-- Add version-scoped progress and immutable, idempotent SRS review events.
-- Existing aggregate progress is attached to the initial immutable question revision.

ALTER TABLE "question_srs_progress" ADD COLUMN "revisionId" UUID;

UPDATE "question_srs_progress" AS progress
SET "revisionId" = (
  SELECT id FROM "question_revisions"
  WHERE "questionId" = progress."questionId"
  ORDER BY revision ASC
  LIMIT 1
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "question_srs_progress" WHERE "revisionId" IS NULL) THEN
    RAISE EXCEPTION 'Cannot associate existing SRS progress with an initial question revision';
  END IF;
END $$;

ALTER TABLE "question_srs_progress" ALTER COLUMN "revisionId" SET NOT NULL;
DROP INDEX "question_srs_progress_userId_questionId_key";
ALTER TABLE "question_srs_progress"
  ADD CONSTRAINT "question_srs_progress_revisionId_fkey"
  FOREIGN KEY ("revisionId") REFERENCES "question_revisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "question_srs_progress_userId_revisionId_key" ON "question_srs_progress"("userId", "revisionId");
CREATE INDEX "question_srs_progress_userId_questionId_idx" ON "question_srs_progress"("userId", "questionId");

CREATE TABLE "srs_review_events" (
  "id" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "questionId" UUID NOT NULL,
  "revisionId" UUID NOT NULL,
  "rating" VARCHAR(8) NOT NULL,
  "reviewedAt" TIMESTAMP(3) NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "idempotencyKey" UUID NOT NULL,
  "payloadHash" CHAR(64) NOT NULL,
  "sequence" INTEGER NOT NULL,
  "result" JSONB NOT NULL,
  CONSTRAINT "srs_review_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "srs_review_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "srs_review_events_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "questions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "srs_review_events_revisionId_fkey" FOREIGN KEY ("revisionId") REFERENCES "question_revisions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "srs_review_events_rating_check" CHECK ("rating" IN ('AGAIN', 'HARD', 'GOOD', 'EASY')),
  CONSTRAINT "srs_review_events_sequence_check" CHECK ("sequence" > 0)
);

CREATE UNIQUE INDEX "srs_review_events_userId_idempotencyKey_key" ON "srs_review_events"("userId", "idempotencyKey");
CREATE UNIQUE INDEX "srs_review_events_userId_revisionId_sequence_key" ON "srs_review_events"("userId", "revisionId", "sequence");
CREATE INDEX "srs_review_events_userId_revisionId_receivedAt_idx" ON "srs_review_events"("userId", "revisionId", "receivedAt");
CREATE INDEX "srs_review_events_userId_questionId_receivedAt_idx" ON "srs_review_events"("userId", "questionId", "receivedAt");

CREATE FUNCTION "reject_srs_review_event_mutation"() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'SRS review events are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "srs_review_events_immutable"
BEFORE UPDATE OR DELETE ON "srs_review_events"
FOR EACH ROW EXECUTE FUNCTION "reject_srs_review_event_mutation"();
