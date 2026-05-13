-- AlterEnum
ALTER TYPE "DiscountType" ADD VALUE 'BOGO';

-- AlterTable
ALTER TABLE "Coupon" ADD COLUMN     "freeItem" JSONB,
ADD COLUMN     "itemRestrictions" JSONB;
