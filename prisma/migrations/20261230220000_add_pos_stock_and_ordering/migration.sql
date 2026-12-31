-- AlterTable
ALTER TABLE "Restaurant" ADD COLUMN     "posAccepting" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "posMinPickupMinutes" INTEGER;

-- CreateTable
CREATE TABLE "PosStock" (
    "restaurantId" TEXT NOT NULL,
    "stock" JSONB NOT NULL,

    CONSTRAINT "PosStock_pkey" PRIMARY KEY ("restaurantId")
);

-- AddForeignKey
ALTER TABLE "PosStock" ADD CONSTRAINT "PosStock_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

