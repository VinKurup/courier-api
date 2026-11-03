import { Controller, Get, Req } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from 'src/prisma/prisma.service';

const CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Catch-up endpoint hit by the dashboard whenever the socket reconnects
 * after a disconnect. Returns all orders/reservations the operator hasn't
 * acknowledged yet, scoped to the last 24h so we don't dredge up ancient
 * un-acked records on first ever load.
 */
@Controller('notifications')
export class NotificationsCatchupController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('pending')
  async getPending(@Req() req: Request) {
    const organizationId = req.organization!.id;
    const since = new Date(Date.now() - CATCHUP_WINDOW_MS);

    const [pendingOrders, unackedReservations] = await Promise.all([
      this.prisma.order.findMany({
        where: {
          restaurant: { organizationId },
          acknowledgedAt: null,
          createdAt: { gte: since },
        },
        select: {
          id: true,
          restaurantId: true,
          orderNumber: true,
          customerName: true,
          totalInCents: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.reservation.findMany({
        where: {
          organizationId,
          acknowledgedAt: null,
          OR: [{ createdAt: { gte: since } }, { guestChangedAt: { gte: since } }],
        },
        select: {
          id: true,
          restaurantId: true,
          reservedAt: true,
          partySize: true,
          customerName: true,
          createdAt: true,
          status: true,
          guestChangedAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    return { pendingOrders, unackedReservations };
  }
}
