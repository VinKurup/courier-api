-- AlterEnum
ALTER TYPE "LoyaltyTransactionReason" ADD VALUE 'REFUND_REVERSAL';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "refundReason" TEXT,
ADD COLUMN     "refundedAt" TIMESTAMPTZ,
ADD COLUMN     "refundedBy" TEXT,
ADD COLUMN     "refundedInCents" INTEGER NOT NULL DEFAULT 0;
