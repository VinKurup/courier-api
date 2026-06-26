-- CreateEnum
CREATE TYPE "HeartbeatCycleStatus" AS ENUM ('PROPOSED', 'SENT', 'SKIPPED');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "heartbeatEnabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Newsletter" ADD COLUMN     "campaignKey" TEXT;

-- CreateTable
CREATE TABLE "HeartbeatCycle" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "HeartbeatCycleStatus" NOT NULL DEFAULT 'PROPOSED',
    "triggerKind" TEXT NOT NULL,
    "triggerDetail" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "bodyText" TEXT NOT NULL,
    "newsletterId" TEXT,
    "skipReason" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "HeartbeatCycle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HeartbeatCycle_organizationId_status_idx" ON "HeartbeatCycle"("organizationId", "status");

-- CreateIndex
CREATE INDEX "HeartbeatCycle_organizationId_createdAt_idx" ON "HeartbeatCycle"("organizationId", "createdAt");

-- AddForeignKey
ALTER TABLE "HeartbeatCycle" ADD CONSTRAINT "HeartbeatCycle_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

