import { Injectable, NotFoundException } from '@nestjs/common';
import { fromZonedTime } from 'date-fns-tz';
import { PrismaService } from 'src/prisma/prisma.service';
import { DayOfWeek } from 'src/generated/prisma/client';

const DAY_OF_WEEK: Record<number, DayOfWeek> = {
  0: DayOfWeek.SUNDAY,
  1: DayOfWeek.MONDAY,
  2: DayOfWeek.TUESDAY,
  3: DayOfWeek.WEDNESDAY,
  4: DayOfWeek.THURSDAY,
  5: DayOfWeek.FRIDAY,
  6: DayOfWeek.SATURDAY,
};

export interface OpenWindow {
  openUtc: Date;
  closeUtc: Date;
  /** Set when the day's hours came from an OperatingException (holiday / special). */
  exceptionReason?: string | null;
}

export interface IsOpenResult {
  isOpen: boolean;
  /** Next open instant (ISO) if currently closed; current open instant otherwise. */
  opensAt?: string;
  /** Current close instant (ISO) if currently open. */
  closesAt?: string;
  /** Human-readable reason when an exception is in effect. */
  reason?: string;
  /** Within opening hours, but the POS paused online orders or is offline. */
  paused?: boolean;
  /** Shortest time to pickup, if the POS has set one. */
  minPickupMinutes?: number;
}

/** Online ordering pauses when a connected POS hasn't asked for orders for this long. */
const POS_OFFLINE_AFTER_MS = 2 * 60_000;

/**
 * Single source of truth for "is the restaurant open at instant T."
 *
 * Used by both the reservations availability service (to compute bookable
 * windows) and the public storefront (to hide the order CTA when closed).
 * Times in OperatingHour/OperatingException are wall-clock strings in
 * `restaurant.timezone`; this service resolves them to UTC instants.
 */
@Injectable()
export class RestaurantAvailabilityService {
  constructor(private prisma: PrismaService) {}

  /**
   * Resolve the open/close UTC window for a restaurant-local date. Returns
   * null when fully closed (no OperatingHour row for the weekday, or an
   * OperatingException with isClosed=true and no time override).
   *
   * Past-midnight closes (e.g. "02:00") bump to the next UTC day.
   */
  async resolveOpenWindow(restaurantId: string, date: string, timezone: string): Promise<OpenWindow | null> {
    const dayStartUtc = fromZonedTime(`${date}T00:00:00`, timezone);
    const dayOfWeek = DAY_OF_WEEK[this.weekdayIndex(dayStartUtc, timezone)];

    const [exception, weekly] = await Promise.all([
      this.prisma.operatingException.findUnique({
        where: { restaurantId_date: { restaurantId, date: new Date(`${date}T00:00:00Z`) } },
      }),
      this.prisma.operatingHour.findFirst({
        where: { restaurantId, dayOfWeek },
      }),
    ]);

    let openTime: string | null = null;
    let closeTime: string | null = null;
    let exceptionReason: string | null | undefined;
    if (exception) {
      if (exception.isClosed && !exception.openTime) return null;
      openTime = exception.openTime ?? weekly?.openTime ?? null;
      closeTime = exception.closeTime ?? weekly?.closeTime ?? null;
      exceptionReason = exception.reason;
    } else if (weekly) {
      openTime = weekly.openTime;
      closeTime = weekly.closeTime;
    }
    if (!openTime || !closeTime) return null;

    const openUtc = fromZonedTime(`${date}T${openTime}:00`, timezone);
    let closeUtc = fromZonedTime(`${date}T${closeTime}:00`, timezone);
    if (closeUtc <= openUtc) {
      closeUtc = new Date(closeUtc.getTime() + 24 * 60 * 60_000);
    }
    return { openUtc, closeUtc, exceptionReason };
  }

  /**
   * Is the restaurant currently open at `instant` (defaults to now)?
   *
   * Checks today's window in the restaurant's tz; if instant is before today's
   * open, returns `opensAt = today's open`. If instant is after today's close
   * (or fully closed today), looks ahead up to 14 days for the next open day
   * and returns that as `opensAt`.
   */
  async isOpenAt(restaurantId: string, instant: Date = new Date()): Promise<IsOpenResult> {
    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: restaurantId },
      select: {
        timezone: true,
        posEnabled: true,
        posLastSeenAt: true,
        posAccepting: true,
        posMinPickupMinutes: true,
      },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const tz = restaurant.timezone;
    const todayInTz = this.localDateString(instant, tz);
    const today = await this.resolveOpenWindow(restaurantId, todayInTz, tz);

    if (today && instant >= today.openUtc && instant < today.closeUtc) {
      const posLastSeen = restaurant.posLastSeenAt?.getTime() ?? 0;
      const posOffline = instant.getTime() - posLastSeen > POS_OFFLINE_AFTER_MS;
      if (restaurant.posEnabled && (posOffline || !restaurant.posAccepting)) {
        return { isOpen: false, paused: true, reason: 'Online ordering is paused' };
      }
      return {
        isOpen: true,
        closesAt: today.closeUtc.toISOString(),
        minPickupMinutes: restaurant.posEnabled ? (restaurant.posMinPickupMinutes ?? undefined) : undefined,
        reason: today.exceptionReason ?? undefined,
      };
    }

    if (today && instant < today.openUtc) {
      return {
        isOpen: false,
        opensAt: today.openUtc.toISOString(),
        reason: today.exceptionReason ?? undefined,
      };
    }

    for (let i = 1; i <= 14; i++) {
      const future = new Date(instant.getTime() + i * 24 * 60 * 60_000);
      const dateStr = this.localDateString(future, tz);
      const win = await this.resolveOpenWindow(restaurantId, dateStr, tz);
      if (win) {
        return {
          isOpen: false,
          opensAt: win.openUtc.toISOString(),
          reason: win.exceptionReason ?? undefined,
        };
      }
    }
    return { isOpen: false };
  }

  private weekdayIndex(at: Date, timezone: string): number {
    const fmt = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: timezone });
    const short = fmt.format(at);
    const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return map[short] ?? 0;
  }

  /** "YYYY-MM-DD" for the given instant in the supplied IANA timezone. */
  private localDateString(at: Date, timezone: string): string {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return fmt.format(at);
  }
}
