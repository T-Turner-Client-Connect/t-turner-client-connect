-- Client communications, separated: Tabitha opens individual clients for bookkeeping questions,
-- and missing-identity-document notices get their own switch (off by default). New columns only.
ALTER TABLE "Client" ADD COLUMN "askClientOpenAt" TIMESTAMP(3);
ALTER TABLE "Client" ADD COLUMN "askClientOpenById" TEXT;
ALTER TABLE "IntegrationSettings" ADD COLUMN "identityNoticesOn" BOOLEAN;
ALTER TABLE "IntegrationSettings" ADD COLUMN "identityNoticesChangedById" TEXT;
ALTER TABLE "IntegrationSettings" ADD COLUMN "identityNoticesChangedAt" TIMESTAMP(3);
