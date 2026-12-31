-- AlterTable
ALTER TABLE "MenuItem" ADD COLUMN     "taxes" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "OrderItem" ADD COLUMN     "taxes" JSONB;

-- Stored POS menus: a dish now has a list of taxes, `taxRateIds`, in place of `taxRateId`.
UPDATE "PosMenu" SET "menu" = jsonb_set("menu", '{dishes}', (
  SELECT jsonb_agg((dish - 'taxRateId') || jsonb_build_object('taxRateIds', jsonb_build_array(dish->'taxRateId')) ORDER BY i)
  FROM jsonb_array_elements("menu"->'dishes') WITH ORDINALITY AS d(dish, i)
));

-- Dishes that are already online from a POS menu keep their tax.
UPDATE "MenuItem" m SET "taxes" = jsonb_build_array(rate)
FROM "PosMenu" p
JOIN "Restaurant" r ON r."id" = p."restaurantId",
  jsonb_array_elements(p."menu"->'dishes') AS dish,
  jsonb_array_elements(p."menu"->'taxRates') AS rate
WHERE m."organizationId" = r."organizationId"
  AND m."externalId" = dish->>'id'
  AND rate->>'id' = dish->'taxRateIds'->>0;
