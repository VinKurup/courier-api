/*
  Warnings:

  - You are about to drop the column `billingCity` on the `Order` table. All the data in the column will be lost.
  - You are about to drop the column `billingCountry` on the `Order` table. All the data in the column will be lost.
  - You are about to drop the column `billingPostalCode` on the `Order` table. All the data in the column will be lost.
  - You are about to drop the column `billingState` on the `Order` table. All the data in the column will be lost.
  - You are about to drop the column `billingStreet1` on the `Order` table. All the data in the column will be lost.
  - You are about to drop the column `billingStreet2` on the `Order` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "Order" DROP COLUMN "billingCity",
DROP COLUMN "billingCountry",
DROP COLUMN "billingPostalCode",
DROP COLUMN "billingState",
DROP COLUMN "billingStreet1",
DROP COLUMN "billingStreet2";
