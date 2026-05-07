-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('ONLINE', 'IN_STORE');

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "billingCity" TEXT,
ADD COLUMN     "billingCountry" TEXT,
ADD COLUMN     "billingPostalCode" TEXT,
ADD COLUMN     "billingState" TEXT,
ADD COLUMN     "billingStreet1" TEXT,
ADD COLUMN     "billingStreet2" TEXT,
ADD COLUMN     "paymentMethod" "PaymentMethod";

-- AlterTable
ALTER TABLE "Restaurant" ADD COLUMN     "acceptedPaymentMethods" "PaymentMethod"[] DEFAULT ARRAY['ONLINE', 'IN_STORE']::"PaymentMethod"[];
