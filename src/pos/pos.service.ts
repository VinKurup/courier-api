import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { OrderStatus, Prisma } from 'src/generated/prisma/client';
import { DispatchService } from 'src/dispatch/dispatch.service';
import { EmailService } from 'src/notifications/email.service';
import { OrderEventsService } from 'src/order-events/order-events.service';
import { RealtimeService } from 'src/realtime/realtime.service';
import type { PosStatus, PosStatusDto } from './dto/pos-order.dto';
import { posOrderInclude, toPosOrder } from './pos-order.mapper';

const CANCELLED: OrderStatus[] = [OrderStatus.CANCELLED, OrderStatus.REFUNDED];
const FINISHED: OrderStatus[] = [OrderStatus.PICKED_UP, OrderStatus.DELIVERED, OrderStatus.COMPLETED];

const POS_STATUS_BY_ORDER_STATUS: Partial<Record<OrderStatus, PosStatus>> = {
  CONFIRMED: 'accepted',
  PREPARING: 'preparing',
  READY: 'ready',
  PICKED_UP: 'picked_up',
  CANCELLED: 'cancelled',
};

@Injectable()
export class PosService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatch: DispatchService,
    private readonly email: EmailService,
    private readonly events: OrderEventsService,
    private readonly realtime: RealtimeService,
  ) {}

  async getOrders(restaurantId: string) {
    await this.prisma.restaurant.update({ where: { id: restaurantId }, data: { posLastSeenAt: new Date() } });
    const orders = await this.prisma.order.findMany({
      where: { restaurantId, posPendingVersion: { not: null } },
      include: posOrderInclude,
      orderBy: { createdAt: 'asc' },
    });
    return { orders: orders.map(toPosOrder) };
  }

  /** Matching on the version keeps a cancellation queued if it lands just before the POS confirms the order itself. */
  async confirmReceived(restaurantId: string, orderId: string, version: number) {
    await this.findOrder(restaurantId, orderId);
    await this.prisma.order.updateMany({
      where: { id: orderId, posPendingVersion: version },
      data: { posPendingVersion: null },
    });
    return { id: orderId, version };
  }

  async updateStatus(
    restaurantId: string,
    orderId: string,
    dto: PosStatusDto,
  ): Promise<{ id: string; status: PosStatus; pickupAt: Date | null }> {
    const order = await this.findOrder(restaurantId, orderId);
    const isCancel = dto.status === 'rejected' || dto.status === 'cancelled';
    const answer = (status: PosStatus, pickupAt = order.estimatedReadyAt) => ({ id: orderId, status, pickupAt });

    if (CANCELLED.includes(order.status)) {
      if (isCancel) return answer(dto.status);
      throw new ConflictException({ code: 'order_cancelled', message: 'This order was already cancelled' });
    }
    if (FINISHED.includes(order.status)) {
      if (dto.status === 'picked_up') return answer('picked_up');
      throw new ConflictException({ code: 'order_finished', message: 'This order was already picked up' });
    }
    if (isCancel) {
      await this.dispatch.cancelOrder(orderId, order.restaurant.organizationId, {
        reason: dto.reason!,
        refundMode: 'none',
        cancelledByPos: true,
      });
      return answer(dto.status);
    }

    const now = new Date();
    const pickupAt = dto.pickupAt ? new Date(dto.pickupAt) : null;
    let data: Prisma.OrderUpdateManyMutationInput | null = null;
    if (dto.status === 'accepted') {
      // Past PENDING, "accepted" only changes the pickup time, and only until the food is ready.
      const newTime = pickupAt?.getTime() !== order.estimatedReadyAt?.getTime();
      if (order.status === OrderStatus.PENDING) {
        data = { status: OrderStatus.CONFIRMED, estimatedReadyAt: pickupAt };
      } else if (order.status !== OrderStatus.READY && newTime) {
        data = { estimatedReadyAt: pickupAt };
      }
    } else if (dto.status === 'preparing' && order.status !== OrderStatus.PREPARING) {
      data = { status: OrderStatus.PREPARING };
    } else if (dto.status === 'ready' && order.status !== OrderStatus.READY) {
      data = { status: OrderStatus.READY, readyAt: order.readyAt ?? now };
    } else if (dto.status === 'picked_up') {
      data = { status: OrderStatus.PICKED_UP, readyAt: order.readyAt ?? now, pickedUpAt: now };
    }
    // A repeat: nothing to change, nothing to send.
    if (!data) return answer(POS_STATUS_BY_ORDER_STATUS[order.status]!);

    const { count } = await this.prisma.order.updateMany({
      where: { id: orderId, status: order.status },
      data: {
        ...data,
        confirmedAt: order.confirmedAt ?? now,
        acknowledgedAt: order.acknowledgedAt ?? now,
      },
    });
    // The status changed under us (e.g. the 10-minute cancel). Start over from the new one.
    if (count === 0) return this.updateStatus(restaurantId, orderId, dto);

    const status = (data.status as OrderStatus | undefined) ?? order.status;
    await this.events.record({
      orderId,
      type: 'POS_STATUS',
      payload: { status: dto.status, previousStatus: order.status, pickupAt: dto.pickupAt ?? null },
    });
    // readyAt is kept when "ready" is undone, so points are credited and the guest is told only once.
    const firstReady = !order.readyAt && !!data.readyAt;
    if (firstReady) await this.dispatch.creditLoyaltyOnPickupReady(orderId);
    if (dto.status === 'accepted') await this.email.sendOrderAccepted(orderId);
    if (dto.status === 'ready' && firstReady) await this.email.sendOrderReady(orderId);
    if (dto.status === 'picked_up') await this.email.sendOrderPickedUp(orderId);

    const { organizationId } = order.restaurant;
    if (!order.acknowledgedAt) this.realtime.emitOrderAcked(organizationId, orderId, null);
    this.realtime.emitOrderStatus(organizationId, orderId, status);
    return answer(POS_STATUS_BY_ORDER_STATUS[status]!, dto.status === 'accepted' ? pickupAt : order.estimatedReadyAt);
  }

  /** Only orders that were handed to the POS (acceptBy is set) can be seen or changed by it. */
  private async findOrder(restaurantId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, restaurantId, acceptBy: { not: null } },
      include: { restaurant: { select: { organizationId: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }
}
