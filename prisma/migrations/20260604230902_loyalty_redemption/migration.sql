-- AlterEnum
ALTER TYPE "LoyaltyTransactionReason" ADD VALUE 'REDEMPTION_REVERSAL';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "loyaltyPointsSpent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "loyaltyRewardId" TEXT;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_loyaltyRewardId_fkey" FOREIGN KEY ("loyaltyRewardId") REFERENCES "LoyaltyReward"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Exactly-once redemption debit per order: a replayed/concurrent webhook
-- delivery that tries to insert a second REDEMPTION row for the same order
-- hits this and raises P2002, which applyRedemption swallows as a no-op.
CREATE UNIQUE INDEX "LoyaltyTransaction_orderId_redemption_key"
  ON "LoyaltyTransaction" ("orderId")
  WHERE "reason" = 'REDEMPTION';
