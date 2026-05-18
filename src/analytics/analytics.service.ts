import { Injectable } from '@nestjs/common';
import { fromZonedTime } from 'date-fns-tz';
import { PrismaService } from 'src/prisma/prisma.service';
import { OrderStatus } from 'src/generated/prisma/client';

const EXCLUDED_STATUSES: OrderStatus[] = [OrderStatus.CANCELLED, OrderStatus.REFUNDED];

export interface PeriodTotals {
  revenueInCents: number;
  orderCount: number;
  avgOrderValueInCents: number;
}

export interface DailyRevenuePoint {
  /** "YYYY-MM-DD" in the restaurant's local timezone */
  date: string;
  revenueInCents: number;
  orderCount: number;
}

export interface HourlyOrderPoint {
  /** 0-23, in the restaurant's local timezone */
  hour: number;
  count: number;
}

export interface TopItem {
  name: string;
  quantity: number;
  revenueInCents: number;
}

export interface AnalyticsSummary {
  timezone: string;
  /** Local date for "today" in the restaurant's timezone — disambiguates the period the client is viewing. */
  today: PeriodTotals & { date: string };
  yesterday: PeriodTotals & { date: string };
  last7Days: PeriodTotals & { dailyRevenue: DailyRevenuePoint[] };
  ordersByHour: HourlyOrderPoint[];
  topItems: TopItem[];
}

@Injectable()
export class AnalyticsService {
  constructor(private prisma: PrismaService) {}

  async getSummary(restaurantId: string, timezone: string): Promise<AnalyticsSummary> {
    const now = new Date();
    const todayDate = this.localDateString(now, timezone);
    const yesterdayDate = this.shiftDate(todayDate, -1);

    const todayStart = fromZonedTime(`${todayDate}T00:00:00`, timezone);
    const tomorrowStart = fromZonedTime(`${this.shiftDate(todayDate, 1)}T00:00:00`, timezone);
    const yesterdayStart = fromZonedTime(`${yesterdayDate}T00:00:00`, timezone);
    const sevenDaysAgoDate = this.shiftDate(todayDate, -6); // 7-day window = today + 6 prior
    const sevenDaysAgoStart = fromZonedTime(`${sevenDaysAgoDate}T00:00:00`, timezone);

    // Single query for last-7-days orders; partition in memory. Avoids 3+ round-trips
    // and keeps the dashboard load cheap. At pilot scale (<1k orders/restaurant/week)
    // this is fine; if it grows past that, we'd switch to date_trunc aggregates in SQL.
    const recentOrders = await this.prisma.order.findMany({
      where: {
        restaurantId,
        status: { notIn: EXCLUDED_STATUSES },
        createdAt: { gte: sevenDaysAgoStart, lt: tomorrowStart },
      },
      select: {
        totalInCents: true,
        createdAt: true,
      },
    });

    const todayOrders = recentOrders.filter(
      (o) => o.createdAt >= todayStart && o.createdAt < tomorrowStart,
    );
    const yesterdayOrders = recentOrders.filter(
      (o) => o.createdAt >= yesterdayStart && o.createdAt < todayStart,
    );

    const dailyRevenue = this.buildDailyRevenue(recentOrders, todayDate, timezone);
    const ordersByHour = this.buildHourlyDistribution(todayOrders, timezone);
    const topItems = await this.getTopItems(restaurantId, sevenDaysAgoStart, tomorrowStart);

    return {
      timezone,
      today: { date: todayDate, ...this.totals(todayOrders) },
      yesterday: { date: yesterdayDate, ...this.totals(yesterdayOrders) },
      last7Days: { ...this.totals(recentOrders), dailyRevenue },
      ordersByHour,
      topItems,
    };
  }

  private totals(orders: { totalInCents: number }[]): PeriodTotals {
    const revenueInCents = orders.reduce((sum, o) => sum + o.totalInCents, 0);
    const orderCount = orders.length;
    return {
      revenueInCents,
      orderCount,
      avgOrderValueInCents: orderCount === 0 ? 0 : Math.round(revenueInCents / orderCount),
    };
  }

  private buildDailyRevenue(
    orders: { totalInCents: number; createdAt: Date }[],
    todayDate: string,
    timezone: string,
  ): DailyRevenuePoint[] {
    const buckets = new Map<string, { revenueInCents: number; orderCount: number }>();
    for (let i = 6; i >= 0; i--) {
      buckets.set(this.shiftDate(todayDate, -i), { revenueInCents: 0, orderCount: 0 });
    }
    for (const order of orders) {
      const localDate = this.localDateString(order.createdAt, timezone);
      const bucket = buckets.get(localDate);
      if (bucket) {
        bucket.revenueInCents += order.totalInCents;
        bucket.orderCount += 1;
      }
    }
    return [...buckets.entries()].map(([date, b]) => ({ date, ...b }));
  }

  private buildHourlyDistribution(
    orders: { createdAt: Date }[],
    timezone: string,
  ): HourlyOrderPoint[] {
    const counts = new Array(24).fill(0);
    const hourFmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: '2-digit',
      hour12: false,
    });
    for (const order of orders) {
      // Intl returns "24" at midnight in some locales; normalize to 0.
      const raw = parseInt(hourFmt.format(order.createdAt), 10);
      const hour = Number.isFinite(raw) ? raw % 24 : 0;
      counts[hour] += 1;
    }
    return counts.map((count, hour) => ({ hour, count }));
  }

  private async getTopItems(
    restaurantId: string,
    startUtc: Date,
    endUtc: Date,
  ): Promise<TopItem[]> {
    const grouped = await this.prisma.orderItem.groupBy({
      by: ['name'],
      where: {
        order: {
          restaurantId,
          status: { notIn: EXCLUDED_STATUSES },
          createdAt: { gte: startUtc, lt: endUtc },
        },
      },
      _sum: { quantity: true, totalInCents: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: 5,
    });
    return grouped.map((row) => ({
      name: row.name,
      quantity: row._sum.quantity ?? 0,
      revenueInCents: row._sum.totalInCents ?? 0,
    }));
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

  private shiftDate(yyyyMmDd: string, days: number): string {
    const [y, m, d] = yyyyMmDd.split('-').map(Number);
    const utc = new Date(Date.UTC(y, m - 1, d));
    utc.setUTCDate(utc.getUTCDate() + days);
    const yy = utc.getUTCFullYear();
    const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(utc.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }
}
