-- Payroll change requests clients send from the portal (the office makes the change at ADP).
-- Additive: a new table only; nothing existing is changed.
CREATE TABLE IF NOT EXISTS "PayrollChangeRequest" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "employeeName" TEXT,
    "effectiveDate" DATE,
    "details" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
    "submittedByPortalId" TEXT NOT NULL,
    "submittedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedTo" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "notifiedOk" BOOLEAN NOT NULL DEFAULT false,
    "handledById" TEXT,
    "handledAt" TIMESTAMP(3),
    "officeNote" TEXT,
    CONSTRAINT "PayrollChangeRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "PayrollChangeRequest_clientId_createdAt_idx" ON "PayrollChangeRequest"("clientId", "createdAt");
CREATE INDEX IF NOT EXISTS "PayrollChangeRequest_status_idx" ON "PayrollChangeRequest"("status");
DO $$ BEGIN
  ALTER TABLE "PayrollChangeRequest" ADD CONSTRAINT "PayrollChangeRequest_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
