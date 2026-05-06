/*
  Warnings:

  - The values [ASSIGNED] on the enum `OrderStatus` will be removed. If these variants are still used in the database, this will fail.
  - You are about to drop the `Connection` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `User` table. If the table is not empty, all the data it contains will be lost.

*/
-- CreateEnum
CREATE TYPE "OperatorTag" AS ENUM ('default', 'power');

-- Backfill orders that used the dropped ASSIGNED status (legacy in-house dispatch).
-- Without this the enum cast below fails on rows still holding the removed value.
UPDATE "Order" SET "status" = 'CONFIRMED' WHERE "status" = 'ASSIGNED';

-- AlterEnum
BEGIN;
CREATE TYPE "OrderStatus_new" AS ENUM ('PENDING', 'CONFIRMED', 'PREPARING', 'READY', 'PICKED_UP', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'REFUNDED');
ALTER TABLE "public"."Order" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Order" ALTER COLUMN "status" TYPE "OrderStatus_new" USING ("status"::text::"OrderStatus_new");
ALTER TYPE "OrderStatus" RENAME TO "OrderStatus_old";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";
DROP TYPE "public"."OrderStatus_old";
ALTER TABLE "Order" ALTER COLUMN "status" SET DEFAULT 'PENDING';
COMMIT;

-- DropForeignKey
ALTER TABLE "ApiKey" DROP CONSTRAINT "ApiKey_createdById_fkey";

-- DropForeignKey
ALTER TABLE "Connection" DROP CONSTRAINT "Connection_restaurantId_fkey";

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "accountId" TEXT;

-- DropTable
DROP TABLE "Connection";

-- DropTable
DROP TABLE "User";

-- DropEnum
DROP TYPE "ConnectionType";

-- DropEnum
DROP TYPE "UserTag";

-- CreateTable
CREATE TABLE "Operator" (
    "id" TEXT NOT NULL,
    "tags" "OperatorTag"[] DEFAULT ARRAY['default']::"OperatorTag"[],
    "updatedAt" TIMESTAMPTZ NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Operator_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Customer_accountId_idx" ON "Customer"("accountId");

-- AddForeignKey
ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "Operator"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
