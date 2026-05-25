-- AlterTable
ALTER TABLE "Restaurant" ADD COLUMN     "collectsTax" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "taxNumber" TEXT;
