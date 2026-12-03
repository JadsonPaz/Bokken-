-- Immutably retain each reviewable question version. No cascade can remove history.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE "question_revisions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "questionId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "contentHash" CHAR(64) NOT NULL,
    "presentation" JSONB NOT NULL,
    "correction" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "question_revisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "question_revisions_questionId_revision_key" ON "question_revisions"("questionId", "revision");
CREATE UNIQUE INDEX "question_revisions_questionId_contentHash_key" ON "question_revisions"("questionId", "contentHash");
CREATE INDEX "question_revisions_questionId_createdAt_idx" ON "question_revisions"("questionId", "createdAt");

ALTER TABLE "question_revisions" ADD CONSTRAINT "question_revisions_questionId_fkey"
FOREIGN KEY ("questionId") REFERENCES "questions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Seed one deterministic initial revision for every retained question, including soft-deleted rows.
WITH question_state AS (
  SELECT q."id", q."type", q."statement", q."explanation", q."expectedAnswer", q."createdAt",
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id', o."id", 'text', o."text", 'orderIndex', o."orderIndex") ORDER BY o."orderIndex", o."id")
      FROM "question_options" o WHERE o."questionId" = q."id" AND o."retiredAt" IS NULL), '[]'::jsonb) AS presentation_options,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('id', o."id", 'isCorrect', o."isCorrect", 'orderIndex', o."orderIndex") ORDER BY o."orderIndex", o."id")
      FROM "question_options" o WHERE o."questionId" = q."id" AND o."retiredAt" IS NULL), '[]'::jsonb) AS correction_options
  FROM "questions" q
), payloads AS (
  SELECT *,
    jsonb_build_object('type', "type", 'statement', "statement", 'options', presentation_options) AS presentation_payload,
    jsonb_build_object('explanation', "explanation", 'expectedAnswer', "expectedAnswer", 'options', correction_options) AS correction_payload
  FROM question_state
)
INSERT INTO "question_revisions" ("id", "questionId", "revision", "contentHash", "presentation", "correction", "createdAt")
SELECT gen_random_uuid(), "id", 1,
  encode(digest(presentation_payload::text || E'\n' || correction_payload::text, 'sha256'), 'hex'),
  presentation_payload, correction_payload, "createdAt"
FROM payloads;
