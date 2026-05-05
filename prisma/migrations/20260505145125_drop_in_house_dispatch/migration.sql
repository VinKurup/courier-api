/*
  Warnings:

  - You are about to drop the `AllowedDriver` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `Assignment` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `Driver` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "Assignment" DROP CONSTRAINT "Assignment_driverId_fkey";

-- DropForeignKey
ALTER TABLE "Assignment" DROP CONSTRAINT "Assignment_orderId_fkey";

-- DropForeignKey
ALTER TABLE "Driver" DROP CONSTRAINT "Driver_userId_fkey";

-- DropTable
DROP TABLE "AllowedDriver";

-- DropTable
DROP TABLE "Assignment";

-- DropTable
DROP TABLE "Driver";

-- DropEnum
DROP TYPE "AssignmentStatus";

-- DropEnum
DROP TYPE "DriverStatus";
