-- Tax document audit, second pass: the tax year and hashed SSN/EIN last fours printed on each
-- checked document (never the digits), and what Coetha read from pictures and scans (names and
-- masked last fours only). New columns and a new table only.
ALTER TABLE "TaxDocumentAuditItem" ADD COLUMN "year" INTEGER;
ALTER TABLE "TaxDocumentAuditItem" ADD COLUMN "idHashes" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "DocumentIdentityRead" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "readable" BOOLEAN NOT NULL,
    "text" TEXT NOT NULL,
    "kind" TEXT,
    "model" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DocumentIdentityRead_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DocumentIdentityRead_documentId_key" ON "DocumentIdentityRead"("documentId");
