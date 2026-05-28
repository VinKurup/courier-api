-- Collapse COMPLETED into SEATED: completion was a redundant second click for
-- the host; SEATED already carries "they showed up." Preserve historical
-- "completed" rows as SEATED so reporting still distinguishes them from NO_SHOW.
UPDATE "Reservation" SET "status" = 'SEATED' WHERE "status" = 'COMPLETED';

-- Drop the enum value via the standard rename-and-cast dance, since Postgres
-- doesn't support removing an enum value in place.
ALTER TYPE "ReservationStatus" RENAME TO "ReservationStatus_old";
CREATE TYPE "ReservationStatus" AS ENUM ('CONFIRMED', 'CANCELLED', 'NO_SHOW', 'SEATED');
ALTER TABLE "Reservation"
    ALTER COLUMN "status" DROP DEFAULT,
    ALTER COLUMN "status" TYPE "ReservationStatus" USING "status"::text::"ReservationStatus",
    ALTER COLUMN "status" SET DEFAULT 'CONFIRMED';
DROP TYPE "ReservationStatus_old";

-- Drop the now-unused completedAt timestamp; SEATED's seatedAt covers the
-- "they were here" timestamp.
ALTER TABLE "Reservation" DROP COLUMN "completedAt";
