-- CreateTable
CREATE TABLE "MenuIngestionJob" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "sourceRef" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "errorMessage" TEXT,
    "extracted" JSONB,
    "proposedCategories" JSONB,
    "appliedAt" TIMESTAMPTZ,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MenuIngestionJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MenuIngestionJob_organizationId_createdAt_idx" ON "MenuIngestionJob"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "MenuIngestionJob_restaurantId_idx" ON "MenuIngestionJob"("restaurantId");
