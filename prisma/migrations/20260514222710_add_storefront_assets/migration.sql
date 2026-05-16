-- CreateEnum
CREATE TYPE "StorefrontAssetKind" AS ENUM ('IMAGE', 'COLOR', 'FONT', 'TEXT');

-- CreateTable
CREATE TABLE "StorefrontAsset" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "kind" "StorefrontAssetKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "sourceUrl" TEXT,
    "sourcePage" TEXT,
    "contextHint" TEXT,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "ingestionJobId" TEXT,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StorefrontAsset_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "StorefrontAsset_organizationId_kind_hidden_idx" ON "StorefrontAsset"("organizationId", "kind", "hidden");

-- CreateIndex
CREATE INDEX "StorefrontAsset_ingestionJobId_idx" ON "StorefrontAsset"("ingestionJobId");

-- AddForeignKey
ALTER TABLE "StorefrontAsset" ADD CONSTRAINT "StorefrontAsset_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
