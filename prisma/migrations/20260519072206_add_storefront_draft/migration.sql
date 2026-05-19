-- AlterTable
ALTER TABLE "Storefront" ADD COLUMN     "draft" JSONB,
ADD COLUMN     "draftUpdatedAt" TIMESTAMPTZ;
