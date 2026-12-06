-- A bank account connected again with a new sign-in is a reconnect of the existing connection:
-- when that happened, so retrieval links the re-sent history to the rows already stored.
ALTER TABLE "BankConnection" ADD COLUMN IF NOT EXISTS "relinkedAt" TIMESTAMP(3);
