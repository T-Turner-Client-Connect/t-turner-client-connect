-- Tax document audit: one run over every staff-uploaded tax document for 2022-2025, and one row
-- per document with what was found and what was done. New tables only; nothing existing changes.
CREATE TABLE "TaxDocumentAuditRun" (
    "id" TEXT NOT NULL,
    "fromYear" INTEGER NOT NULL,
    "toYear" INTEGER NOT NULL,
    "startedById" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "total" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "TaxDocumentAuditRun_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TaxDocumentAuditRun_startedAt_idx" ON "TaxDocumentAuditRun"("startedAt");

CREATE TABLE "TaxDocumentAuditItem" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "detail" TEXT,
    "action" TEXT,
    "movedToClientId" TEXT,
    "visibilityBefore" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TaxDocumentAuditItem_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TaxDocumentAuditItem_runId_documentId_key" ON "TaxDocumentAuditItem"("runId", "documentId");
CREATE INDEX "TaxDocumentAuditItem_runId_outcome_idx" ON "TaxDocumentAuditItem"("runId", "outcome");
ALTER TABLE "TaxDocumentAuditItem" ADD CONSTRAINT "TaxDocumentAuditItem_runId_fkey" FOREIGN KEY ("runId") REFERENCES "TaxDocumentAuditRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
