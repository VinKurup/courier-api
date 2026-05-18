/*
  Warnings:

  - A unique constraint covering the columns `[organizationId,email]` on the table `Customer` will be added. If there are existing duplicate values, this will fail.

*/
-- DropIndex
DROP INDEX "Customer_email_idx";

-- AlterTable
ALTER TABLE "Customer" ALTER COLUMN "phone" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Order" ALTER COLUMN "customerPhone" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Reservation" ALTER COLUMN "customerPhone" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Customer_organizationId_email_key" ON "Customer"("organizationId", "email");
