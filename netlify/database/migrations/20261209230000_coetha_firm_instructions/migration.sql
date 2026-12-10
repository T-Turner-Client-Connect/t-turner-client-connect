-- Coetha's standing instructions for every business (Tabitha's, applied to all clients).
-- Additive: a new table only; nothing existing is changed.
CREATE TABLE IF NOT EXISTS "CoethaFirmInstruction" (
    "id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),
    "removedById" TEXT,
    CONSTRAINT "CoethaFirmInstruction_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CoethaFirmInstruction_removedAt_idx" ON "CoethaFirmInstruction"("removedAt");
