-- SmartDrive AI (Mileage Tracker) Phase 1. Additive only: new tables; nothing existing is changed.
CREATE TABLE IF NOT EXISTS "MileageAccount" (
    "id" TEXT NOT NULL, "clientId" TEXT NOT NULL,
    "enabledByOffice" BOOLEAN NOT NULL DEFAULT false, "enabledById" TEXT, "enabledAt" TIMESTAMP(3),
    "shareWithCoetha" BOOLEAN NOT NULL DEFAULT false, "shareChangedAt" TIMESTAMP(3), "shareChangedByPortalId" TEXT,
    "reminders" TEXT NOT NULL DEFAULT 'OFF', "lastReminderAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MileageAccount_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MileageAccount_clientId_key" ON "MileageAccount"("clientId");

CREATE TABLE IF NOT EXISTS "MileageTrip" (
    "id" TEXT NOT NULL, "accountId" TEXT NOT NULL, "date" DATE NOT NULL,
    "startedAt" TIMESTAMP(3), "endedAt" TIMESTAMP(3), "milesTenths" INTEGER NOT NULL, "method" TEXT NOT NULL,
    "classification" TEXT NOT NULL DEFAULT 'UNCLASSIFIED', "purpose" TEXT, "platform" TEXT,
    "fromPlace" TEXT, "toPlace" TEXT, "roundTrip" BOOLEAN NOT NULL DEFAULT false,
    "odometerStart" INTEGER, "odometerEnd" INTEGER, "vehicleId" TEXT, "shiftId" TEXT, "routeEnc" TEXT,
    "needsReview" BOOLEAN NOT NULL DEFAULT false, "reviewReason" TEXT, "createdByPortalId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, "deletedAt" TIMESTAMP(3),
    CONSTRAINT "MileageTrip_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MileageTrip_accountId_date_idx" ON "MileageTrip"("accountId", "date");
CREATE INDEX IF NOT EXISTS "MileageTrip_accountId_classification_idx" ON "MileageTrip"("accountId", "classification");

CREATE TABLE IF NOT EXISTS "MileageTripChange" (
    "id" TEXT NOT NULL, "tripId" TEXT NOT NULL, "changes" JSONB NOT NULL, "byPortalId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MileageTripChange_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MileageTripChange_tripId_at_idx" ON "MileageTripChange"("tripId", "at");

CREATE TABLE IF NOT EXISTS "MileageVehicle" (
    "id" TEXT NOT NULL, "accountId" TEXT NOT NULL, "name" TEXT NOT NULL, "year" INTEGER, "make" TEXT, "model" TEXT,
    "archivedAt" TIMESTAMP(3), "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MileageVehicle_pkey" PRIMARY KEY ("id")
);
CREATE TABLE IF NOT EXISTS "MileageOdometer" (
    "id" TEXT NOT NULL, "vehicleId" TEXT NOT NULL, "year" INTEGER NOT NULL, "startReading" INTEGER, "endReading" INTEGER,
    CONSTRAINT "MileageOdometer_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MileageOdometer_vehicleId_year_key" ON "MileageOdometer"("vehicleId", "year");

CREATE TABLE IF NOT EXISTS "MileagePlace" (
    "id" TEXT NOT NULL, "accountId" TEXT NOT NULL, "name" TEXT NOT NULL, "kind" TEXT NOT NULL DEFAULT 'OTHER',
    "address" TEXT, "positionEnc" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "archivedAt" TIMESTAMP(3),
    CONSTRAINT "MileagePlace_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "MileageShift" (
    "id" TEXT NOT NULL, "accountId" TEXT NOT NULL, "startedAt" TIMESTAMP(3) NOT NULL, "endedAt" TIMESTAMP(3),
    "platform" TEXT, "vehicleId" TEXT, "note" TEXT,
    CONSTRAINT "MileageShift_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "MileageShift_accountId_startedAt_idx" ON "MileageShift"("accountId", "startedAt");
CREATE TABLE IF NOT EXISTS "MileageShiftPause" (
    "id" TEXT NOT NULL, "shiftId" TEXT NOT NULL, "kind" TEXT NOT NULL, "startedAt" TIMESTAMP(3) NOT NULL, "endedAt" TIMESTAMP(3),
    CONSTRAINT "MileageShiftPause_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "MileageRate" (
    "id" TEXT NOT NULL, "effectiveFrom" DATE NOT NULL, "rateTenthCents" INTEGER NOT NULL, "setById" TEXT NOT NULL,
    "setAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MileageRate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MileageRate_effectiveFrom_key" ON "MileageRate"("effectiveFrom");

DO $$ BEGIN
  ALTER TABLE "MileageAccount" ADD CONSTRAINT "MileageAccount_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileageTrip" ADD CONSTRAINT "MileageTrip_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MileageAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileageTripChange" ADD CONSTRAINT "MileageTripChange_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "MileageTrip"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileageVehicle" ADD CONSTRAINT "MileageVehicle_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MileageAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileageOdometer" ADD CONSTRAINT "MileageOdometer_vehicleId_fkey" FOREIGN KEY ("vehicleId") REFERENCES "MileageVehicle"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileagePlace" ADD CONSTRAINT "MileagePlace_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MileageAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileageShift" ADD CONSTRAINT "MileageShift_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "MileageAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "MileageShiftPause" ADD CONSTRAINT "MileageShiftPause_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "MileageShift"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
