CREATE TABLE "offline_receipts" (
  "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "key" UUID NOT NULL,
  "hash" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  PRIMARY KEY ("userId", "key")
);
