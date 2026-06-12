/*
  Warnings:

  - The `hashtags` column on the `ContentCycle` table would be dropped and recreated. This will lead to data loss if there is data in the column.
  - Added the required column `updatedAt` to the `LocalEvent` table without a default value. This is not possible if the table is not empty.
  - Added the required column `updatedAt` to the `MusicTrack` table without a default value. This is not possible if the table is not empty.

*/
-- DropIndex
DROP INDEX "ContentCycle_organizationId_idx";

-- AlterTable
ALTER TABLE "ContentCycle" DROP COLUMN "hashtags",
ADD COLUMN     "hashtags" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "LocalEvent" ADD COLUMN     "updatedAt" TIMESTAMPTZ NOT NULL;

-- AlterTable
ALTER TABLE "MusicTrack" ADD COLUMN     "updatedAt" TIMESTAMPTZ NOT NULL;

-- CreateIndex
CREATE INDEX "ContentClip_requestedByCycleId_idx" ON "ContentClip"("requestedByCycleId");

-- CreateIndex
CREATE INDEX "ContentCycle_organizationId_status_idx" ON "ContentCycle"("organizationId", "status");

-- CreateIndex
CREATE INDEX "ContentDecision_cycleId_idx" ON "ContentDecision"("cycleId");

-- CreateIndex
CREATE INDEX "CycleClipRequest_fulfilledByClipId_idx" ON "CycleClipRequest"("fulfilledByClipId");

-- AddForeignKey
ALTER TABLE "ContentClip" ADD CONSTRAINT "ContentClip_requestedByCycleId_fkey" FOREIGN KEY ("requestedByCycleId") REFERENCES "ContentCycle"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CycleClipRequest" ADD CONSTRAINT "CycleClipRequest_fulfilledByClipId_fkey" FOREIGN KEY ("fulfilledByClipId") REFERENCES "ContentClip"("id") ON DELETE SET NULL ON UPDATE CASCADE;
