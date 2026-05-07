-- AlterTable
ALTER TABLE "Storefront" ADD COLUMN     "customDomainCfHostnameId" TEXT,
ADD COLUMN     "customDomainCheckedAt" TIMESTAMPTZ,
ADD COLUMN     "customDomainStatus" TEXT;

-- CreateTable
CREATE TABLE "IngestionJob" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "errorMessage" TEXT,
    "extracted" JSONB,
    "proposedSections" JSONB,
    "proposedTheme" JSONB,
    "proposedMenuItems" JSONB,
    "appliedAt" TIMESTAMPTZ,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IngestionJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IngestionJob_organizationId_createdAt_idx" ON "IngestionJob"("organizationId", "createdAt");
