-- One worker at a time for the tax document audit: a short lease on the run. New column only.
ALTER TABLE "TaxDocumentAuditRun" ADD COLUMN "leaseUntil" TIMESTAMP(3);
