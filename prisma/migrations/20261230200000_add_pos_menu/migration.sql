-- AlterTable
ALTER TABLE "MenuCategory" ADD COLUMN     "externalId" TEXT;

-- AlterTable
ALTER TABLE "Modifier" ADD COLUMN     "archivedAt" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "taxRatePercent" DOUBLE PRECISION;

-- CreateTable
CREATE TABLE "PosMenu" (
    "restaurantId" TEXT NOT NULL,
    "menu" JSONB NOT NULL,
    "receivedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "PosMenu_pkey" PRIMARY KEY ("restaurantId")
);

-- CreateIndex
CREATE UNIQUE INDEX "MenuCategory_restaurantId_externalId_key" ON "MenuCategory"("restaurantId", "externalId");

-- AddForeignKey
ALTER TABLE "PosMenu" ADD CONSTRAINT "PosMenu_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

