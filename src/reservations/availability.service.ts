import { Injectable, NotFoundException, ConflictException, BadRequestException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, ReservationStatus, ReservationBucket } from 'src/generated/prisma/client';
import { RestaurantAvailabilityService } from 'src/restaurants/restaurant-availability.service';

const MAX_RETURNED_SLOTS = 200;

export interface AvailabilitySlot {
  /** Absolute UTC instant of the slot start, aligned to the window grid. */
  time: string;
  /** False when this bucket is at capacity for the slot, or the slot is past the booking cutoff. */
  available: boolean;
}

export interface AvailabilityResult {
  slots: AvailabilitySlot[];
  /** True when no bucket covers the requested party size. */
  partySizeUnsupported: boolean;
  /** True when the restaurant is fully closed that day (hours or exception). */
  closed: boolean;
}

/**
 * Slot-cap / pacing capacity model.
 *
 * Restaurants define party-size buckets ([min, max] inclusive) with a
 * per-window cap. The day's hours are quantized into `reservationWindowMinutes`
 * slots; each slot in the matching bucket is bookable while
 * `count(reservations at this exact slot, in this bucket) < cap`.
 *
 * The slot grid is anchored at the day's open instant — `openUtc + n*window`.
 * Reservation rows store `reservedAt` aligned to that grid so the cap check
 * is a simple equality count rather than a range scan.
 */
@Injectable()
export class AvailabilityService {
  constructor(
    private prisma: PrismaService,
    private restaurantAvailability: RestaurantAvailabilityService,
  ) {}

  async getAvailability(restaurantId: string, date: string, partySize: number): Promise<AvailabilityResult> {
    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: restaurantId },
      select: {
        timezone: true,
        reservationWindowMinutes: true,
        defaultTurnTimeMinutes: true,
        reservationCutoffMinutes: true,
      },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const window = await this.restaurantAvailability.resolveOpenWindow(restaurantId, date, restaurant.timezone);
    if (!window) return { slots: [], partySizeUnsupported: false, closed: true };

    const buckets = await this.prisma.reservationBucket.findMany({
      where: { restaurantId },
      orderBy: { minPartySize: 'asc' },
    });
    const bucket = findBucketFor(partySize, buckets);
    if (!bucket) return { slots: [], partySizeUnsupported: true, closed: false };

    const windowMs = restaurant.reservationWindowMinutes * 60_000;
    // Last bookable slot leaves room for the informational turn time so the
    // customer's reservation isn't visually past closing on the confirmation.
    const lastStart = new Date(window.closeUtc.getTime() - restaurant.defaultTurnTimeMinutes * 60_000);
    // Slots starting before this instant are past the online booking cutoff.
    const earliestBookable = Date.now() + restaurant.reservationCutoffMinutes * 60_000;

    // Pull all active reservations for the day and bucket the counts by slot.
    const existing = await this.prisma.reservation.findMany({
      where: {
        restaurantId,
        status: { in: [ReservationStatus.CONFIRMED, ReservationStatus.SEATED] },
        reservedAt: { gte: window.openUtc, lte: window.closeUtc },
        partySize: { gte: bucket.minPartySize, lte: bucket.maxPartySize },
      },
      select: { reservedAt: true },
    });
    const countByIso = new Map<string, number>();
    for (const r of existing) {
      const k = r.reservedAt.toISOString();
      countByIso.set(k, (countByIso.get(k) ?? 0) + 1);
    }

    const slots: AvailabilitySlot[] = [];
    for (
      let t = window.openUtc.getTime();
      t <= lastStart.getTime() && slots.length < MAX_RETURNED_SLOTS;
      t += windowMs
    ) {
      const iso = new Date(t).toISOString();
      const count = countByIso.get(iso) ?? 0;
      slots.push({ time: iso, available: count < bucket.capacityPerWindow && t >= earliestBookable });
    }

    return { slots, partySizeUnsupported: false, closed: false };
  }

  /**
   * Quantize a desired booking instant to the restaurant's slot grid for the
   * day it falls in. Returns the snapped instant + the matching bucket, or
   * throws when the request is outside operating hours or no bucket matches.
   * Called from ReservationsService.create inside its transaction.
   */
  async resolveSlotAndBucket(
    restaurantId: string,
    partySize: number,
    reservedAt: Date,
    tx: Prisma.TransactionClient,
  ): Promise<{ reservedAt: Date; bucket: ReservationBucket }> {
    const restaurant = await tx.restaurant.findUnique({
      where: { id: restaurantId },
      select: { timezone: true, reservationWindowMinutes: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const dateStr = formatDateInTz(reservedAt, restaurant.timezone);
    const window = await this.restaurantAvailability.resolveOpenWindow(restaurantId, dateStr, restaurant.timezone);
    if (!window) {
      throw new BadRequestException('Restaurant is closed on that date');
    }

    const buckets = await tx.reservationBucket.findMany({ where: { restaurantId } });
    const bucket = findBucketFor(partySize, buckets);
    if (!bucket) {
      throw new BadRequestException('Party size is not supported');
    }

    const windowMs = restaurant.reservationWindowMinutes * 60_000;
    const offset = reservedAt.getTime() - window.openUtc.getTime();
    if (offset < 0 || reservedAt >= window.closeUtc) {
      throw new BadRequestException('Time is outside operating hours');
    }
    const snappedMs = window.openUtc.getTime() + Math.round(offset / windowMs) * windowMs;
    return { reservedAt: new Date(snappedMs), bucket };
  }

  /**
   * Check that the slot has remaining capacity for the bucket and throw 409
   * otherwise. Caller passes the already-snapped slot + bucket from
   * resolveSlotAndBucket so we don't recompute the grid.
   */
  async assertSlotHasCapacity(
    restaurantId: string,
    bucket: ReservationBucket,
    reservedAt: Date,
    tx: Prisma.TransactionClient,
    /** Reservation being moved — it must not count against its own new slot. */
    excludeId?: string,
  ): Promise<void> {
    const count = await tx.reservation.count({
      where: {
        restaurantId,
        ...(excludeId ? { id: { not: excludeId } } : {}),
        reservedAt,
        partySize: { gte: bucket.minPartySize, lte: bucket.maxPartySize },
        status: { in: [ReservationStatus.CONFIRMED, ReservationStatus.SEATED] },
      },
    });
    if (count >= bucket.capacityPerWindow) {
      throw new ConflictException('No availability for that time and party size');
    }
  }
}

function findBucketFor(partySize: number, buckets: ReservationBucket[]): ReservationBucket | null {
  return buckets.find((b) => partySize >= b.minPartySize && partySize <= b.maxPartySize) ?? null;
}

// Format an absolute instant as YYYY-MM-DD in the given IANA tz. Used to look
// up the operating-hour row for the calendar day the reservation falls on.
function formatDateInTz(instant: Date, timezone: string): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  // en-CA emits YYYY-MM-DD directly.
  return fmt.format(instant);
}
