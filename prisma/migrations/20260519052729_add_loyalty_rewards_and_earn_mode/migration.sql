-- CreateEnum
CREATE TYPE "LoyaltyEarnMode" AS ENUM ('PER_DOLLAR', 'PER_ORDER');

-- AlterTable
ALTER TABLE "LoyaltyProgram"
    DROP COLUMN "redemptionRateCentsPerPoint",
    DROP COLUMN "minRedemptionPoints",
    ADD COLUMN "earnMode" "LoyaltyEarnMode" NOT NULL DEFAULT 'PER_DOLLAR',
    ADD COLUMN "earnPointsPerOrder" INTEGER NOT NULL DEFAULT 10;

-- AlterTable
ALTER TABLE "LoyaltyTransaction" ADD COLUMN "rewardId" TEXT;

-- CreateTable
CREATE TABLE "LoyaltyReward" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "menuItemId" TEXT,
    "pointCost" INTEGER NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LoyaltyReward_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LoyaltyReward_programId_sortOrder_idx" ON "LoyaltyReward"("programId", "sortOrder");

-- CreateIndex
CREATE INDEX "LoyaltyReward_menuItemId_idx" ON "LoyaltyReward"("menuItemId");

-- CreateIndex
CREATE INDEX "LoyaltyTransaction_rewardId_idx" ON "LoyaltyTransaction"("rewardId");

-- AddForeignKey
ALTER TABLE "LoyaltyReward" ADD CONSTRAINT "LoyaltyReward_programId_fkey" FOREIGN KEY ("programId") REFERENCES "LoyaltyProgram"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyReward" ADD CONSTRAINT "LoyaltyReward_menuItemId_fkey" FOREIGN KEY ("menuItemId") REFERENCES "MenuItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LoyaltyTransaction" ADD CONSTRAINT "LoyaltyTransaction_rewardId_fkey" FOREIGN KEY ("rewardId") REFERENCES "LoyaltyReward"("id") ON DELETE SET NULL ON UPDATE CASCADE;
