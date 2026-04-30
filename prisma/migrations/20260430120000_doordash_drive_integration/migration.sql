-- DoorDash Drive integration: replace in-house courier formula with DoorDash quote
-- + restaurant offset policy. Drop CourierPartner. Add Order.courierCostInCents.

-- CreateEnum
CREATE TYPE "DeliveryOffsetMode" AS ENUM ('PASSTHROUGH', 'ABSORB_ALL', 'FIXED_OFFSET', 'FREE_OVER_THRESHOLD');

-- AlterTable: add offset policy columns alongside the old free-delivery threshold
ALTER TABLE "Restaurant"
  ADD COLUMN "deliveryOffsetAmountInCents" INTEGER,
  ADD COLUMN "deliveryOffsetMode" "DeliveryOffsetMode" NOT NULL DEFAULT 'PASSTHROUGH';

-- Backfill: any restaurant that had a free-delivery threshold becomes FREE_OVER_THRESHOLD
-- with the threshold amount carried into deliveryOffsetAmountInCents.
UPDATE "Restaurant"
SET "deliveryOffsetMode" = 'FREE_OVER_THRESHOLD',
    "deliveryOffsetAmountInCents" = "freeDeliveryThresholdInCents"
WHERE "freeDeliveryThresholdInCents" IS NOT NULL;

-- AlterTable: drop the old column now that data is preserved
ALTER TABLE "Restaurant" DROP COLUMN "freeDeliveryThresholdInCents";

-- AlterTable: track DoorDash's quote separately from the customer-facing delivery fee.
ALTER TABLE "Order" ADD COLUMN "courierCostInCents" INTEGER NOT NULL DEFAULT 0;

-- DropTable: in-house courier pricing is replaced by DoorDash's quote API + env vars.
DROP TABLE "CourierPartner";
