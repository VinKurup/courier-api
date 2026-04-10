import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from 'src/prisma/prisma.service';
import { DriversService } from 'src/drivers/drivers.service';
import { Order, OrderStatus, OrderType, DriverStatus, AssignmentStatus, Assignment } from 'src/generated/prisma/client';
import { CreateOrderDto } from './dto/create-order.dto';
import { DISPATCH_QUEUE } from 'src/queues/queues.module';

const ASSIGNMENT_TIMEOUT_MS = 30_000; // 30 seconds
const DEFAULT_MAX_DELIVERY_RADIUS_KM = 10;

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);

  constructor(
    private prisma: PrismaService,
    private driversService: DriversService,
    @InjectQueue(DISPATCH_QUEUE) private dispatchQueue: Queue,
  ) {}

  /** Get a delivery fee quote based on distance from restaurant to delivery address */
  async getDeliveryQuote(
    restaurantId: string,
    deliveryLat: number,
    deliveryLng: number,
  ): Promise<{ feeInCents: number; available: boolean; distanceKm: number }> {
    const restaurant = await this.prisma.restaurant.findUnique({ where: { id: restaurantId } });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    if (!restaurant.deliveryEnabled) {
      return { feeInCents: 0, available: false, distanceKm: 0 };
    }

    const distanceKm = haversine(restaurant.lat, restaurant.lng, deliveryLat, deliveryLng);
    const maxRadius = restaurant.maxDeliveryRadiusKm ?? DEFAULT_MAX_DELIVERY_RADIUS_KM;

    if (distanceKm > maxRadius) {
      return { feeInCents: 0, available: false, distanceKm: Math.round(distanceKm * 10) / 10 };
    }

    // Get courier partner pricing (use first active partner, or fall back to defaults)
    const partner = await this.prisma.courierPartner.findFirst({ where: { isActive: true } });
    const baseFee = partner?.baseFeeInCents ?? 250;
    const perKmFee = partner?.perKmFeeInCents ?? 80;
    const minFee = partner?.minFeeInCents ?? 350;
    const maxFee = partner?.maxFeeInCents ?? 1200;

    const calculatedFee = baseFee + Math.round(perKmFee * distanceKm);
    const feeInCents = Math.min(maxFee, Math.max(minFee, calculatedFee));

    return {
      feeInCents,
      available: true,
      distanceKm: Math.round(distanceKm * 10) / 10,
    };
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
      await this.dispatchQueue.add('assign', { orderId });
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
