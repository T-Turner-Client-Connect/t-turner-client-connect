-- Mileage Tracker (client portal, from January 1, 2027). Additive: new tables and new columns with defaults.
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "mileageAddOn" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "mileageAddOnAt" TIMESTAMP(3);
ALTER TABLE "Client" ADD COLUMN IF NOT EXISTS "mileageAddOnById" TEXT;

CREATE TABLE IF NOT EXISTS "MileageTrip" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "milesTenths" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "fromPlace" TEXT,
    "toPlace" TEXT,
    "roundTrip" BOOLEAN NOT NULL DEFAULT false,
    "odometerStart" INTEGER,
    "odometerEnd" INTEGER,
    "createdByPortalId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    CONSTRAINT "MileageTrip_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MileageTrip_clientId_date_idx" ON "MileageTrip"("clientId", "date");
DO $$ BEGIN
  ALTER TABLE "MileageTrip" ADD CONSTRAINT "MileageTrip_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "MileageRate" (
    "year" INTEGER NOT NULL,
    "rateTenthCents" INTEGER NOT NULL,
    "setById" TEXT NOT NULL,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MileageRate_pkey" PRIMARY KEY ("year")
);
