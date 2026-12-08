-- Dated tax classification elections (e.g. an S-corporation election effective 2027-01-01).
-- Additive: the profile's classification is unchanged and stays in force before the election.
CREATE TABLE IF NOT EXISTS "TaxElection" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "classification" TEXT NOT NULL,
    "effectiveDate" DATE NOT NULL,
    "priorClassification" TEXT,
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMP(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,
    CONSTRAINT "TaxElection_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "TaxElection_clientId_effectiveDate_idx" ON "TaxElection"("clientId", "effectiveDate");
DO $$ BEGIN
  ALTER TABLE "TaxElection" ADD CONSTRAINT "TaxElection_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
