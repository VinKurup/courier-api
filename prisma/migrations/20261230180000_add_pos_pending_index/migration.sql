-- The POS asks for unconfirmed orders every 5 seconds. Partial, so it stays small
-- as order history grows. Prisma's schema can't express it, hence raw SQL.
CREATE INDEX "Order_restaurantId_posPending_idx"
  ON "Order" ("restaurantId", "createdAt")
  WHERE "posPendingVersion" IS NOT NULL;
