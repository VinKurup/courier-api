-- Exactly-once redemption reversal per order: a refund and the charge.refunded
-- webhook can both fire reverseRedemption; the second insert hits this and
-- raises P2002, swallowed as a no-op.
CREATE UNIQUE INDEX "LoyaltyTransaction_orderId_redemptionReversal_key"
  ON "LoyaltyTransaction" ("orderId")
  WHERE "reason" = 'REDEMPTION_REVERSAL';
