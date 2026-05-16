import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReservationStatus, Table } from 'src/generated/prisma/client';
import { RestaurantAvailabilityService } from 'src/restaurants/restaurant-availability.service';

const SLOT_GRANULARITY_MINUTES = 15;
const MAX_RETURNED_SLOTS = 200;

export interface AvailabilitySlot {
  /** Absolute UTC instant when the reservation would start. */
  time: string;
  /** Whether at least one qualifying table is free for the full turn-time window. */
  available: boolean;
}

export interface AvailabilityResult {
  slots: AvailabilitySlot[];
  /** True when no active table has enough seats for the requested party size. */
  partySizeUnsupported: boolean;
  /** True when the restaurant is fully closed that day (hours or exception). */
  closed: boolean;
}

@Injectable()
export class AvailabilityService {
  constructor(
    private prisma: PrismaService,
    private restaurantAvailability: RestaurantAvailabilityService,
  ) {}

  /**
   * Compute bookable slots for a (restaurant, date, partySize) tuple.
   *
   * Date is the restaurant-local calendar day (YYYY-MM-DD). All wall-clock
   * times in `OperatingHour`/`OperatingException` are interpreted in
   * `restaurant.timezone` and converted to UTC instants for comparison.
   *
   * Algorithm:
   *  1. Resolve the day's open window: prefer `OperatingException` over the
   *     weekday `OperatingHour` row. A closed exception or missing hours = no slots.
   *  2. Filter `Table` rows by `seats >= partySize AND isActive`. If none,
   *     return `partySizeUnsupported`.
   *  3. Build candidate start times at 15-minute granularity from open to
   *     (close − defaultTurnTimeMinutes).
   *  4. Load all CONFIRMED/SEATED reservations whose window overlaps the day.
   *  5. For each candidate slot, mark `available` if at least one qualifying
   *     table has no overlapping reservation in `[slot, slot+turnTime)`.
   *  6. Cap to MAX_RETURNED_SLOTS to bound payload.
   */
  async getAvailability(
    restaurantId: string,
    date: string,
    partySize: number,
  ): Promise<AvailabilityResult> {
    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: restaurantId },
      select: { timezone: true, defaultTurnTimeMinutes: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const window = await this.restaurantAvailability.resolveOpenWindow(
      restaurantId,
      date,
      restaurant.timezone,
    );
    if (!window) return { slots: [], partySizeUnsupported: false, closed: true };

    const turnMs = restaurant.defaultTurnTimeMinutes * 60_000;
    const qualifyingTables = await this.prisma.table.findMany({
      where: { restaurantId, isActive: true, seats: { gte: partySize } },
      orderBy: { seats: 'asc' },
    });
    if (qualifyingTables.length === 0) {
      return { slots: [], partySizeUnsupported: true, closed: false };
    }

    // Load any active reservation on those tables that could overlap today.
    // Loading by day window + turn time gives us a small slice; we then check
    // exact overlap per slot in memory.
    const dayStart = window.openUtc;
    const dayEnd = new Date(window.closeUtc.getTime() + turnMs);
    const existing = await this.prisma.reservation.findMany({
      where: {
        restaurantId,
        status: { in: [ReservationStatus.CONFIRMED, ReservationStatus.SEATED] },
        // Reservation overlaps the day if it starts before dayEnd AND
        // (start + duration) is after dayStart. We don't store an explicit
        // end column, so filter by start-before-end then accept the slight
        // over-fetch.
        reservedAt: { gte: new Date(dayStart.getTime() - turnMs), lte: dayEnd },
      },
      select: { reservedAt: true, durationMinutes: true, tableId: true },
    });

    const slots: AvailabilitySlot[] = [];
    const lastStart = new Date(window.closeUtc.getTime() - turnMs);
    for (
      let t = window.openUtc.getTime();
      t <= lastStart.getTime() && slots.length < MAX_RETURNED_SLOTS;
      t += SLOT_GRANULARITY_MINUTES * 60_000
    ) {
      const slotStart = new Date(t);
      const slotEnd = new Date(t + turnMs);
      const available = qualifyingTables.some((table) =>
        !isTableBusy(table, slotStart, slotEnd, existing),
      );
      slots.push({ time: slotStart.toISOString(), available });
    }

    return { slots, partySizeUnsupported: false, closed: false };
  }

  /**
   * Greedy table picker: smallest `seats >= partySize` table that's free for
   * the full window. Returns `null` if none. Used at booking time to assign
   * a `tableId` deterministically.
   */
  async pickAvailableTable(
    restaurantId: string,
    partySize: number,
    reservedAt: Date,
    durationMinutes: number,
  ): Promise<Table | null> {
    const qualifying = await this.prisma.table.findMany({
      where: { restaurantId, isActive: true, seats: { gte: partySize } },
      orderBy: [{ seats: 'asc' }, { sortOrder: 'asc' }],
    });
    if (qualifying.length === 0) return null;

    const slotStart = reservedAt;
    const slotEnd = new Date(reservedAt.getTime() + durationMinutes * 60_000);
    // Load any reservation in the window that could overlap, on any of our tables.
    const tableIds = qualifying.map((t) => t.id);
    const candidates = await this.prisma.reservation.findMany({
      where: {
        tableId: { in: tableIds },
        status: { in: [ReservationStatus.CONFIRMED, ReservationStatus.SEATED] },
        // Same broad pre-filter as getAvailability; exact overlap check below.
        reservedAt: { lte: slotEnd },
      },
      select: { reservedAt: true, durationMinutes: true, tableId: true },
    });

    for (const table of qualifying) {
      if (!isTableBusy(table, slotStart, slotEnd, candidates)) return table;
    }
    return null;
  }

}

function isTableBusy(
  table: { id: string },
  slotStart: Date,
  slotEnd: Date,
  reservations: { reservedAt: Date; durationMinutes: number; tableId: string | null }[],
): boolean {
  for (const r of reservations) {
    if (r.tableId !== table.id) continue;
    const rStart = r.reservedAt.getTime();
    const rEnd = rStart + r.durationMinutes * 60_000;
    // Overlap if rStart < slotEnd AND rEnd > slotStart.
    if (rStart < slotEnd.getTime() && rEnd > slotStart.getTime()) return true;
  }
  return false;
}
