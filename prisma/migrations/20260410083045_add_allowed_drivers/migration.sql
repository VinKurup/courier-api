-- AlterEnum
ALTER TYPE "UserTag" ADD VALUE 'driver';

-- CreateTable
CREATE TABLE "AllowedDriver" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AllowedDriver_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AllowedDriver_email_key" ON "AllowedDriver"("email");
