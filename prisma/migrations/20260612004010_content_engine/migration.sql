-- CreateEnum
CREATE TYPE "ContentCycleStatus" AS ENUM ('PROPOSED', 'ASKED', 'SLOTS_FILLED', 'RENDERING', 'DELIVERED', 'POSTED', 'SKIPPED', 'RENDER_FAILED');

-- CreateTable
CREATE TABLE "ContentCycle" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "ContentCycleStatus" NOT NULL DEFAULT 'PROPOSED',
    "templateId" TEXT NOT NULL,
    "slotAssignments" JSONB,
    "textParams" JSONB,
    "angle" TEXT,
    "caption" TEXT,
    "hashtags" TEXT,
    "askMessage" TEXT,
    "musicTrackId" TEXT,
    "editSpec" JSONB,
    "renderJobId" TEXT,
    "renderSubmittedAt" TIMESTAMPTZ,
    "finalVideoUrl" TEXT,
    "postedPlatform" TEXT,
    "postedUrl" TEXT,
    "viewsDay7" INTEGER,
    "uploadTokenExpiresAt" TIMESTAMPTZ,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContentCycle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContentClip" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "durationSeconds" DOUBLE PRECISION,
    "width" INTEGER,
    "height" INTEGER,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "requestedByCycleId" TEXT,
    "timesUsed" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContentClip_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CycleClipRequest" (
    "id" TEXT NOT NULL,
    "cycleId" TEXT NOT NULL,
    "slotId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "targetSeconds" INTEGER NOT NULL,
    "fulfilledByClipId" TEXT,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CycleClipRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContentPreferences" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "cadencePerWeek" INTEGER NOT NULL DEFAULT 2,
    "noStaffFaces" BOOLEAN NOT NULL DEFAULT false,
    "noAlcohol" BOOLEAN NOT NULL DEFAULT false,
    "noPrices" BOOLEAN NOT NULL DEFAULT false,
    "neverPost" TEXT,
    "toneNotes" TEXT,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContentPreferences_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContentDecision" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "cycleId" TEXT,
    "candidates" JSONB,
    "chosenAngle" TEXT,
    "templateId" TEXT,
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContentDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MusicTrack" (
    "id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "moodTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "licenseRef" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MusicTrack_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LocalEvent" (
    "id" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ NOT NULL,
    "endsAt" TIMESTAMPTZ,
    "notes" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LocalEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContentCycle_organizationId_idx" ON "ContentCycle"("organizationId");

-- CreateIndex
CREATE INDEX "ContentCycle_status_idx" ON "ContentCycle"("status");

-- CreateIndex
CREATE INDEX "ContentClip_organizationId_idx" ON "ContentClip"("organizationId");

-- CreateIndex
CREATE INDEX "CycleClipRequest_cycleId_idx" ON "CycleClipRequest"("cycleId");

-- CreateIndex
CREATE UNIQUE INDEX "ContentPreferences_organizationId_key" ON "ContentPreferences"("organizationId");

-- CreateIndex
CREATE INDEX "ContentDecision_organizationId_idx" ON "ContentDecision"("organizationId");

-- CreateIndex
CREATE INDEX "LocalEvent_region_startsAt_idx" ON "LocalEvent"("region", "startsAt");

-- AddForeignKey
ALTER TABLE "ContentCycle" ADD CONSTRAINT "ContentCycle_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentCycle" ADD CONSTRAINT "ContentCycle_musicTrackId_fkey" FOREIGN KEY ("musicTrackId") REFERENCES "MusicTrack"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentClip" ADD CONSTRAINT "ContentClip_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CycleClipRequest" ADD CONSTRAINT "CycleClipRequest_cycleId_fkey" FOREIGN KEY ("cycleId") REFERENCES "ContentCycle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentPreferences" ADD CONSTRAINT "ContentPreferences_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentDecision" ADD CONSTRAINT "ContentDecision_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentDecision" ADD CONSTRAINT "ContentDecision_cycleId_fkey" FOREIGN KEY ("cycleId") REFERENCES "ContentCycle"("id") ON DELETE SET NULL ON UPDATE CASCADE;
