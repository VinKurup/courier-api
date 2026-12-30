import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, OrderEvent } from 'src/generated/prisma/client';

/**
 * Closed set of audit event types. The `type` column is a free-form string in
 * the DB (so adding a type doesn't need a migration), but call sites should go
 * through this union to avoid drift. Add new types here; the linter will catch
 * typos at every record() call.
 */
export type OrderEventType =
  | 'MARKED_READY'
  | 'MARKED_PICKED_UP'
  | 'CANCELLED'
  | 'POS_STATUS'
  | 'REFUND_ISSUED'
  | 'ITEM_REMOVED'
  | 'ITEM_UPDATED'
  | 'COURIER_DISPATCHED'
  | 'COURIER_FAILED'
  | 'WEBHOOK_PICKED_UP'
  | 'WEBHOOK_DELIVERED'
  | 'WEBHOOK_CANCELLED';

export interface RecordInput {
  orderId: string;
  type: OrderEventType;
  payload?: Prisma.InputJsonValue;
  actorId?: string | null;
  actorRole?: string | null;
}

@Injectable()
export class OrderEventsService {
  private readonly logger = new Logger(OrderEventsService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Append a row to OrderEvent. Audit writes must never block the primary
   * action — a failure here is logged but does not throw. We accept "missing a
   * row" over "operator action fails because audit was down."
   */
  async record(input: RecordInput): Promise<void> {
    try {
      await this.prisma.orderEvent.create({
        data: {
          orderId: input.orderId,
          type: input.type,
          payload: input.payload ?? {},
          actorId: input.actorId ?? null,
          actorRole: input.actorRole ?? null,
        },
      });
    } catch (err) {
      this.logger.error(
        `Failed to record OrderEvent ${input.type} for order ${input.orderId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Timeline for an order — chronological. Validates the order belongs to
   * the requesting org so audit logs can't cross tenants. Operator-name
   * resolution is deferred: actor identity stays raw `actorId` (Clerk user
   * id) for now; the UI renders a generic label until we wire Clerk-side
   * profile lookup.
   */
  async listForOrder(orderId: string, organizationId: string): Promise<OrderEvent[]> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { restaurant: { select: { organizationId: true } } },
    });
    if (!order || order.restaurant.organizationId !== organizationId) {
      throw new NotFoundException('Order not found');
    }
    return this.prisma.orderEvent.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
    });
  }
}
