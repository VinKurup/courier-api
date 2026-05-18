/*
  Warnings:

  - You are about to drop the column `tableId` on the `Reservation` table. All the data in the column will be lost.
  - You are about to drop the `Table` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "Reservation" DROP CONSTRAINT "Reservation_tableId_fkey";

-- DropForeignKey
ALTER TABLE "Table" DROP CONSTRAINT "Table_restaurantId_fkey";

-- DropIndex
DROP INDEX "Reservation_tableId_reservedAt_idx";

-- AlterTable
ALTER TABLE "Reservation" DROP COLUMN "tableId";

-- AlterTable
ALTER TABLE "Restaurant" ADD COLUMN     "reservationWindowMinutes" INTEGER NOT NULL DEFAULT 30;

-- DropTable
DROP TABLE "Table";

-- CreateTable
CREATE TABLE "ReservationBucket" (
    "id" TEXT NOT NULL,
    "restaurantId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "minPartySize" INTEGER NOT NULL,
    "maxPartySize" INTEGER NOT NULL,
    "capacityPerWindow" INTEGER NOT NULL DEFAULT 2,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReservationBucket_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ReservationBucket_restaurantId_idx" ON "ReservationBucket"("restaurantId");

-- AddForeignKey
ALTER TABLE "ReservationBucket" ADD CONSTRAINT "ReservationBucket_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
