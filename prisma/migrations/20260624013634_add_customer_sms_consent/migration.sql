-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "smsOptIn" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "smsOptInAt" TIMESTAMPTZ,
ADD COLUMN     "smsOptInSource" TEXT;
