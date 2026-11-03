import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { RealtimeGateway } from './realtime.gateway';
import type { OrderStatus } from 'src/generated/prisma/client';

export interface OrderNewPayload {
  orderId: string;
  restaurantId: string;
  orderNumber: number;
  customerName: string;
  totalInCents: number;
  createdAt: Date;
}

export interface ReservationNewPayload {
  reservationId: string;
  restaurantId: string;
  reservedAt: Date;
  partySize: number;
  customerName: string;
  /** Present when the guest changed/cancelled via their manage link (absent = new booking). */
  change?: 'RESCHEDULED' | 'CANCELLED';
}

/**
 * Thin wrapper around the socket gateway so callers (DispatchService,
 * ReservationsService) don't depend on the gateway class directly. All emits
 * go to the `org:${organizationId}` room — every operator socket in that
 * org receives them.
 */
@Injectable()
export class RealtimeService {
  private readonly logger = new Logger(RealtimeService.name);

  constructor(
    private readonly gateway: RealtimeGateway,
    private readonly prisma: PrismaService,
  ) {}

  async emitOrderNew(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        restaurantId: true,
        orderNumber: true,
        customerName: true,
        totalInCents: true,
        createdAt: true,
        restaurant: { select: { organizationId: true } },
      },
    });
    if (!order) {
      this.logger.warn(`emitOrderNew: order ${orderId} not found`);
      return;
    }
    const payload: OrderNewPayload = {
      orderId: order.id,
      restaurantId: order.restaurantId,
      orderNumber: order.orderNumber,
      customerName: order.customerName,
      totalInCents: order.totalInCents,
      createdAt: order.createdAt,
    };
    this.gateway.server.to(`org:${order.restaurant.organizationId}`).emit('order:new', payload);
  }

  emitOrderAcked(organizationId: string, orderId: string, byOperatorId: string | null): void {
    this.gateway.server.to(`org:${organizationId}`).emit('order:acked', {
      orderId,
      byOperatorId,
    });
  }

  emitOrderCancelled(organizationId: string, orderId: string): void {
    this.gateway.server.to(`org:${organizationId}`).emit('order:cancelled', { orderId });
  }

  /**
   * Convenience: callers that hold an orderId but not the organizationId
   * (cancellation paths usually do) can use this — we look up the org from
   * the order's restaurant row. No-op if the order is gone.
   */
  async emitOrderCancelledById(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { restaurant: { select: { organizationId: true } } },
    });
    if (!order) return;
    this.emitOrderCancelled(order.restaurant.organizationId, orderId);
  }

  /**
   * Generic status-transition broadcast. The orders page invalidates its
   * Today query on this so a pickup hitting READY (or a delivery hitting
   * DELIVERED) moves between in-flight and finished without waiting for
   * a refetch tick. Cancels keep their dedicated `order:cancelled` event —
   * don't double-emit from a cancel path.
   */
  emitOrderStatus(organizationId: string, orderId: string, status: OrderStatus): void {
    this.gateway.server.to(`org:${organizationId}`).emit('order:status', { orderId, status });
  }

  /** Look up org and emit status. No-op if the order is gone. */
  async emitOrderStatusById(orderId: string, status: OrderStatus): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { restaurant: { select: { organizationId: true } } },
    });
    if (!order) return;
    this.emitOrderStatus(order.restaurant.organizationId, orderId, status);
  }

  async emitReservationNew(reservationId: string, change?: 'RESCHEDULED' | 'CANCELLED'): Promise<void> {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id: reservationId },
      select: {
        id: true,
        organizationId: true,
        restaurantId: true,
        reservedAt: true,
        partySize: true,
        customerName: true,
      },
    });
    if (!reservation) {
      this.logger.warn(`emitReservationNew: reservation ${reservationId} not found`);
      return;
    }
    const payload: ReservationNewPayload = {
      reservationId: reservation.id,
      restaurantId: reservation.restaurantId,
      reservedAt: reservation.reservedAt,
      partySize: reservation.partySize,
      customerName: reservation.customerName,
      ...(change ? { change } : {}),
    };
    this.gateway.server.to(`org:${reservation.organizationId}`).emit('reservation:new', payload);
  }

  emitReservationAcked(organizationId: string, reservationId: string, byOperatorId: string | null): void {
    this.gateway.server.to(`org:${organizationId}`).emit('reservation:acked', {
      reservationId,
      byOperatorId,
    });
  }
}
