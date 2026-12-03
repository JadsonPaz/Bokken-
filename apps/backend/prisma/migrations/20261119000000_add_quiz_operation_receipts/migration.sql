-- Durable request receipts for idempotent quiz skip and completion operations.
-- Existing answer idempotency remains on question_attempts.
CREATE TABLE "quiz_operation_receipts" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "operation" VARCHAR(32) NOT NULL,
    "payloadHash" CHAR(64) NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quiz_operation_receipts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "quiz_operation_receipts_userId_idempotencyKey_key"
ON "quiz_operation_receipts"("userId", "idempotencyKey");

CREATE INDEX "quiz_operation_receipts_sessionId_createdAt_idx"
ON "quiz_operation_receipts"("sessionId", "createdAt");

ALTER TABLE "quiz_operation_receipts"
ADD CONSTRAINT "quiz_operation_receipts_userId_fkey"
FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "quiz_operation_receipts"
ADD CONSTRAINT "quiz_operation_receipts_sessionId_fkey"
FOREIGN KEY ("sessionId") REFERENCES "quiz_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
