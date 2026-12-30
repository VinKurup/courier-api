-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "restaurantId" TEXT;

-- AlterTable
ALTER TABLE "Restaurant" ADD COLUMN     "posEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "posLastSeenAt" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "acceptBy" TIMESTAMPTZ,
ADD COLUMN     "posPendingVersion" INTEGER;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "discountInCents" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "CouponUsage" ADD COLUMN     "releasedAt" TIMESTAMPTZ;

-- AddForeignKey
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
