-- CreateTable
CREATE TABLE "AttributionEvent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "campaignKey" TEXT NOT NULL,
    "customerId" TEXT,
    "tappedAt" TIMESTAMPTZ,
    "orderId" TEXT,
    "convertedValueInCents" INTEGER,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttributionEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AttributionEvent_organizationId_idx" ON "AttributionEvent"("organizationId");

-- CreateIndex
CREATE INDEX "AttributionEvent_campaignKey_idx" ON "AttributionEvent"("campaignKey");

-- CreateIndex
CREATE INDEX "AttributionEvent_orderId_idx" ON "AttributionEvent"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "AttributionEvent_campaignKey_customerId_key" ON "AttributionEvent"("campaignKey", "customerId");

-- AddForeignKey
ALTER TABLE "AttributionEvent" ADD CONSTRAINT "AttributionEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttributionEvent" ADD CONSTRAINT "AttributionEvent_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttributionEvent" ADD CONSTRAINT "AttributionEvent_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

