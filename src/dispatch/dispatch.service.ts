import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { DriversService } from 'src/drivers/drivers.service';
import { Order, OrderStatus, OrderType, DriverStatus, AssignmentStatus, Assignment, DeliveryOffsetMode, Restaurant } from 'src/generated/prisma/client';
import { CreateOrderDto } from './dto/create-order.dto';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';
import { DoorDashService } from 'src/doordash/doordash.service';

const ASSIGNMENT_TIMEOUT_MS = 30_000; // 30 seconds
const DEFAULT_MAX_DELIVERY_RADIUS_KM = 10;

export interface DeliveryQuoteResult {
  available: boolean;
  /** What we owe DoorDash for this delivery. */
  courierCostInCents: number;
  /** What the customer pays at checkout, after the restaurant's offset policy. */
  customerDeliveryLineInCents: number;
  etaMinutes: number;
  distanceKm: number;
  /** Returned only when not available, to render a UX message. */
  reason?: 'delivery_disabled' | 'out_of_range' | 'courier_unavailable';
}

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private prisma: PrismaService,
    private driversService: DriversService,
    private doorDashService: DoorDashService,
    @InjectQueue(DISPATCH_QUEUE) private dispatchQueue: Queue,
  ) {}

  /**
   * Get a delivery fee quote from DoorDash and apply the restaurant's offset policy
   * to compute the customer-facing delivery line.
   */
  async getDeliveryQuote(
    restaurantId: string,
    deliveryAddress: string,
    deliveryLat: number,
    deliveryLng: number,
    subtotalInCents: number,
    dropoffPhoneNumber: string,
  ): Promise<DeliveryQuoteResult> {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id: restaurantId } });
    if (!restaurant) throw new NotFoundException('Restaurant not found');

    const distanceKm = Math.round(haversine(restaurant.lat, restaurant.lng, deliveryLat, deliveryLng) * 10) / 10;

    if (!restaurant.deliveryEnabled) {
      return this.unavailable('delivery_disabled', distanceKm);
    }

    const maxRadius = restaurant.maxDeliveryRadiusKm ?? DEFAULT_MAX_DELIVERY_RADIUS_KM;
    if (distanceKm > maxRadius) {
      return this.unavailable('out_of_range', distanceKm);
    }

    let quote;
    try {
      quote = await this.doorDashService.getQuote({
        externalDeliveryId: `quote_${restaurantId}_${Date.now()}`,
        pickupAddress: this.buildAddress(restaurant),
        dropoffAddress: deliveryAddress,
        pickupPhoneNumber: restaurant.phone,
        dropoffPhoneNumber,
        orderValueInCents: subtotalInCents,
      });
    } catch (err) {
      this.logger.warn(`DoorDash quote failed for restaurant ${restaurantId}: ${(err as Error).message}`);
      return this.unavailable('courier_unavailable', distanceKm);
    }

    const customerDeliveryLineInCents = applyOffsetPolicy(
      quote.feeInCents,
      subtotalInCents,
      restaurant.deliveryOffsetMode,
      restaurant.deliveryOffsetAmountInCents,
    );

    return {
      available: true,
      courierCostInCents: quote.feeInCents,
      customerDeliveryLineInCents,
      etaMinutes: quote.etaMinutes,
      distanceKm,
    };
  }

  private unavailable(reason: NonNullable<DeliveryQuoteResult['reason']>, distanceKm: number): DeliveryQuoteResult {
    return {
      available: false,
      courierCostInCents: 0,
      customerDeliveryLineInCents: 0,
      etaMinutes: 0,
      distanceKm,
      reason,
    };
  }

  private buildAddress(r: Restaurant): string {
    return [r.address, r.address2, r.city, r.province, r.postalCode, r.country].filter(Boolean).join(', ');
  }

  /** Create a new order with relational items and kick off dispatch */
  async createOrder(dto: CreateOrderDto, opts?: { skipDispatch?: boolean }): Promise<Order> {
    return this.prisma.$transaction(async (tx) => {
      // Generate sequential order number per restaurant
      const lastOrder = await tx.order.findFirst({
        where: { restaurantId: dto.restaurantId },
        orderBy: { orderNumber: 'desc' },
        select: { orderNumber: true },
      });
      const orderNumber = (lastOrder?.orderNumber ?? 0) + 1;

      const order = await tx.order.create({
        data: {
          orderNumber,
          restaurantId: dto.restaurantId,
          type: dto.type ?? OrderType.DELIVERY,
          customerId: dto.customerId,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          customerEmail: dto.customerEmail,
          deliveryAddress: dto.deliveryAddress,
          deliveryLat: dto.deliveryLat,
          deliveryLng: dto.deliveryLng,
          deliveryNotes: dto.deliveryNotes,
          deliveryFeeCharged: dto.deliveryFeeCharged ?? true,
          deliveryZoneOverride: dto.deliveryZoneOverride ?? false,
          subtotalInCents: dto.subtotalInCents,
          taxInCents: dto.taxInCents,
          deliveryFeeInCents: dto.deliveryFeeInCents ?? 0,
          courierCostInCents: dto.courierCostInCents ?? 0,
          tipInCents: dto.tipInCents ?? 0,
          discountInCents: dto.discountInCents ?? 0,
          totalInCents: dto.totalInCents,
          notes: dto.notes,
          scheduledFor: dto.scheduledFor ? new Date(dto.scheduledFor) : null,
          items: {
            create: dto.items.map((item) => {
              const modifierTotal = (item.modifiers ?? []).reduce(
                (sum, m) => sum + m.priceInCents * (m.quantity ?? 1),
                0,
              );
              return {
                menuItemId: item.menuItemId,
                name: item.name,
                quantity: item.quantity,
                unitPriceInCents: item.unitPriceInCents,
                totalInCents: item.quantity * item.unitPriceInCents + modifierTotal,
                notes: item.notes,
                modifiers: {
                  create: (item.modifiers ?? []).map((mod) => ({
                    modifierId: mod.modifierId,
                    name: mod.name,
                    priceInCents: mod.priceInCents,
                    quantity: mod.quantity ?? 1,
                  })),
                },
              };
            }),
          },
        },
        include: {
          items: { include: { modifiers: true } },
        },
      });

      // Queue dispatch job for delivery orders (unless payment is pending)
      if (order.type === OrderType.DELIVERY && !opts?.skipDispatch) {
        await this.dispatchQueue.add('assign', { orderId: order.id });
      }

      return order;
    });
  }

  /** Queue dispatch for an order (called after payment confirmation) */
  async dispatchOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) return;
    if (order.type === OrderType.DELIVERY) {
      await this.dispatchQueue.add(
        'create-delivery',
        { orderId },
        { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } },
      );
    }
  }

  /**
   * Create a DoorDash Drive delivery for a paid order. Called from the dispatch
   * BullMQ worker. On 5xx errors throws to trigger BullMQ retry; on 4xx errors
   * marks the order CANCELLED (caller should refund).
   */
  async createDoorDashDelivery(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true, items: true },
    });
    if (!order) {
      this.logger.warn(`createDoorDashDelivery: order ${orderId} not found`);
      return;
    }
    if (order.type !== OrderType.DELIVERY) return;
    if (order.courierExternalId) {
      // Already dispatched to DoorDash — idempotent skip.
      return;
    }
    if (!order.deliveryAddress) {
      this.logger.error(`Order ${orderId} has no deliveryAddress; cannot dispatch`);
      return;
    }

    try {
      const result = await this.doorDashService.createDelivery({
        externalDeliveryId: order.id,
        pickupAddress: this.buildAddress(order.restaurant),
        pickupBusinessName: order.restaurant.name,
        pickupPhoneNumber: order.restaurant.phone,
        dropoffAddress: order.deliveryAddress,
        dropoffPhoneNumber: order.customerPhone,
        dropoffInstructions: order.deliveryNotes ?? undefined,
        dropoffContactGivenName: order.customerName.split(' ')[0],
        dropoffContactFamilyName: order.customerName.split(' ').slice(1).join(' ') || undefined,
        orderValueInCents: order.subtotalInCents,
        tipInCents: order.tipInCents,
      });

      await this.prisma.order.update({
        where: { id: order.id },
        data: {
          courierExternalId: result.externalDeliveryId,
          courierTrackingUrl: result.trackingUrl,
          courierCostInCents: result.feeInCents > 0 ? result.feeInCents : order.courierCostInCents,
          status: OrderStatus.CONFIRMED,
          confirmedAt: new Date(),
        },
      });
      this.logger.log(`Order ${order.id} dispatched to DoorDash (${result.externalDeliveryId})`);
    } catch (err) {
      // BadRequestException = 4xx (permanent) — give up and cancel; ServiceUnavailableException = 5xx — rethrow for BullMQ retry.
      const status = (err as { status?: number }).status;
      if (status && status >= 400 && status < 500) {
        await this.prisma.order.update({
          where: { id: order.id },
          data: {
            status: OrderStatus.CANCELLED,
            cancelledAt: new Date(),
            cancellationReason: `Courier unavailable: ${(err as Error).message}`,
          },
        });
        this.logger.error(`Order ${order.id} cancelled — DoorDash rejected delivery: ${(err as Error).message}`);
        return;
      }
      throw err;
    }
  }

  /** Find the nearest online driver and offer them the order */
  async assignOrder(orderId: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });
    if (!order || order.status !== OrderStatus.PENDING) return;

    // Get IDs of drivers who already declined/expired this order
    const previousAssignments = await this.prisma.assignment.findMany({
      where: {
        orderId,
        status: { in: [AssignmentStatus.DECLINED, AssignmentStatus.EXPIRED] },
      },
      select: { driverId: true },
    });
    const excludeDriverIds = new Set(previousAssignments.map((a) => a.driverId));

    const onlineDrivers = await this.driversService.findOnlineDrivers();
    const available = onlineDrivers.filter((d) => !excludeDriverIds.has(d.id));

    if (available.length === 0) {
      this.logger.warn(`No available drivers for order ${orderId}`);
      return;
    }

    // Sort by distance to restaurant (Haversine)
    const sorted = available
      .filter((d) => d.lastLat != null && d.lastLng != null)
      .sort((a, b) => {
        const distA = haversine(order.restaurant.lat, order.restaurant.lng, a.lastLat!, a.lastLng!);
        const distB = haversine(order.restaurant.lat, order.restaurant.lng, b.lastLat!, b.lastLng!);
        return distA - distB;
      });

    if (sorted.length === 0) {
      this.logger.warn(`No drivers with location data for order ${orderId}`);
      return;
    }

    const nearest = sorted[0];
    const now = new Date();

    const assignment = await this.prisma.assignment.create({
      data: {
        orderId,
        driverId: nearest.id,
        offeredAt: now,
        expiresAt: new Date(now.getTime() + ASSIGNMENT_TIMEOUT_MS),
      },
    });

    this.logger.log(`Offered order ${orderId} to driver ${nearest.id}`);

    // Schedule timeout check
    await this.dispatchQueue.add('timeout', { assignmentId: assignment.id, orderId }, { delay: ASSIGNMENT_TIMEOUT_MS });
  }

  /** Driver accepts an assignment */
  async acceptAssignment(assignmentId: string, userId: string): Promise<Assignment> {
    const driver = await this.driversService.findByUserId(userId);
    if (!driver) throw new NotFoundException('No driver profile');

    const assignment = await this.prisma.assignment.findFirst({
      where: { id: assignmentId, driverId: driver.id, status: AssignmentStatus.OFFERED },
    });
    if (!assignment) throw new NotFoundException('Assignment not found or already responded');

    const [updated] = await this.prisma.$transaction([
      this.prisma.assignment.update({
        where: { id: assignmentId },
        data: { status: AssignmentStatus.ACCEPTED, respondedAt: new Date() },
      }),
      this.prisma.order.update({
        where: { id: assignment.orderId },
        data: { status: OrderStatus.ASSIGNED },
      }),
      this.prisma.driver.update({
        where: { id: driver.id },
        data: { status: DriverStatus.DELIVERING },
      }),
    ]);

    return updated;
  }

  /** Driver declines an assignment — re-dispatch to next driver */
  async declineAssignment(assignmentId: string, userId: string): Promise<Assignment> {
    const driver = await this.driversService.findByUserId(userId);
    if (!driver) throw new NotFoundException('No driver profile');

    const assignment = await this.prisma.assignment.findFirst({
      where: { id: assignmentId, driverId: driver.id, status: AssignmentStatus.OFFERED },
    });
    if (!assignment) throw new NotFoundException('Assignment not found or already responded');

    const updated = await this.prisma.assignment.update({
      where: { id: assignmentId },
      data: { status: AssignmentStatus.DECLINED, respondedAt: new Date() },
    });

    // Re-dispatch to next driver
    await this.dispatchQueue.add('assign', { orderId: assignment.orderId });

    return updated;
  }

  /** Handle assignment timeout — expire and re-dispatch */
  async handleTimeout(assignmentId: string, orderId: string): Promise<void> {
    const assignment = await this.prisma.assignment.findUnique({
      where: { id: assignmentId },
    });
    if (!assignment || assignment.status !== AssignmentStatus.OFFERED) return;

    await this.prisma.assignment.update({
      where: { id: assignmentId },
      data: { status: AssignmentStatus.EXPIRED },
    });

    this.logger.log(`Assignment ${assignmentId} expired, re-dispatching order ${orderId}`);

    // Re-dispatch to next driver
    await this.dispatchQueue.add('assign', { orderId });
  }

  /** Driver marks order as picked up */
  async markPickedUp(orderId: string, userId: string): Promise<Order> {
    const driver = await this.driversService.findByUserId(userId);
    if (!driver) throw new NotFoundException('No driver profile');

    const assignment = await this.prisma.assignment.findFirst({
      where: { orderId, driverId: driver.id, status: AssignmentStatus.ACCEPTED },
    });
    if (!assignment) throw new NotFoundException('No active assignment for this order');

    return this.prisma.order.update({
      where: { id: orderId },
      data: { status: OrderStatus.PICKED_UP, pickedUpAt: new Date() },
    });
  }

  /** Driver marks order as delivered */
  async markDelivered(orderId: string, userId: string): Promise<Order> {
    const driver = await this.driversService.findByUserId(userId);
    if (!driver) throw new NotFoundException('No driver profile');

    const assignment = await this.prisma.assignment.findFirst({
      where: { orderId, driverId: driver.id, status: AssignmentStatus.ACCEPTED },
    });
    if (!assignment) throw new NotFoundException('No active assignment for this order');

    const [order] = await this.prisma.$transaction([
      this.prisma.order.update({
        where: { id: orderId },
        data: { status: OrderStatus.DELIVERED, deliveredAt: new Date() },
      }),
      this.prisma.driver.update({
        where: { id: driver.id },
        data: { status: DriverStatus.ONLINE },
      }),
    ]);

    return order;
  }

  /** Get orders for a restaurant */
  async getOrdersByRestaurant(restaurantId: string, status?: OrderStatus): Promise<Order[]> {
    return this.prisma.order.findMany({
      where: {
        restaurantId,
        ...(status && { status }),
      },
      include: {
        items: { include: { modifiers: true } },
        assignments: { include: { driver: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /** Get active assignments for a driver */
  async getDriverAssignments(userId: string): Promise<Assignment[]> {
    const driver = await this.driversService.findByUserId(userId);
    if (!driver) throw new NotFoundException('No driver profile');

    return this.prisma.assignment.findMany({
      where: {
        driverId: driver.id,
        status: { in: [AssignmentStatus.OFFERED, AssignmentStatus.ACCEPTED] },
      },
      include: {
        order: {
          include: {
            restaurant: true,
            items: { include: { modifiers: true } },
          },
        },
      },
      orderBy: { offeredAt: 'desc' },
    });
  }
}

/** Haversine distance in km between two lat/lng points */
function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRad(deg: number): number {
  return deg * (Math.PI / 180);
}

/**
 * Apply the restaurant's delivery-offset policy to DoorDash's quote
 * to compute what the customer pays at checkout.
 */
function applyOffsetPolicy(
  courierCostInCents: number,
  subtotalInCents: number,
  mode: DeliveryOffsetMode,
  amountInCents: number | null,
): number {
  switch (mode) {
    case DeliveryOffsetMode.ABSORB_ALL:
      return 0;
    case DeliveryOffsetMode.FIXED_OFFSET:
      return Math.max(0, courierCostInCents - (amountInCents ?? 0));
    case DeliveryOffsetMode.FREE_OVER_THRESHOLD:
      return amountInCents != null && subtotalInCents >= amountInCents ? 0 : courierCostInCents;
    case DeliveryOffsetMode.PASSTHROUGH:
    default:
      return courierCostInCents;
  }
}
