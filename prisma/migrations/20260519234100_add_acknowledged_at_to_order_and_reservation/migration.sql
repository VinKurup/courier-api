-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "acknowledgedAt" TIMESTAMPTZ,
ADD COLUMN     "acknowledgedBy" TEXT;

-- AlterTable
ALTER TABLE "Reservation" ADD COLUMN     "acknowledgedAt" TIMESTAMPTZ,
ADD COLUMN     "acknowledgedBy" TEXT;

-- CreateIndex
CREATE INDEX "Order_restaurantId_acknowledgedAt_idx" ON "Order"("restaurantId", "acknowledgedAt");

-- CreateIndex
CREATE INDEX "Reservation_organizationId_acknowledgedAt_idx" ON "Reservation"("organizationId", "acknowledgedAt");
