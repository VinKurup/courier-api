import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReservationStatus, ReservationSource, Prisma } from 'src/generated/prisma/client';
import { CreateReservationDto } from './dto/create-reservation.dto';
import { UpdateReservationDto } from './dto/update-reservation.dto';
import { AvailabilityService } from './availability.service';
import { EmailService } from 'src/notifications/email.service';
import { RealtimeService } from 'src/realtime/realtime.service';

@Injectable()
export class ReservationsService {
  constructor(
    private prisma: PrismaService,
    private availability: AvailabilityService,
    private email: EmailService,
    private realtime: RealtimeService,
  ) {}

  /**
   * Create a reservation, attaching to (or creating) a Customer in the same
   * org by phone — mirrors the Order create path so a customer's reservation
   * and order history hang off the same row.
   *
   * `source` distinguishes staff-entered (STAFF) from public storefront
   * (STOREFRONT). `enforceAcceptsReservations` is true for the public path
   * so a restaurant that has not opted in is treated as not bookable.
   */
  async create(
    restaurantId: string,
    dto: CreateReservationDto,
    source: ReservationSource,
    opts: {
      enforceAcceptsReservations: boolean;
      // Operator path passes their org id so a mismatch returns 404 (parity
      // with the rest of the API). Public path leaves this unset.
      expectedOrganizationId?: string;
    },
  ) {
    const reservedAt = new Date(dto.reservedAt);
    if (Number.isNaN(reservedAt.getTime())) {
      throw new BadRequestException('reservedAt is not a valid date');
    }
    if (reservedAt.getTime() < Date.now() - 60_000) {
      throw new BadRequestException('reservedAt must be in the future');
    }

    return this.prisma
      .$transaction(async (tx) => {
        const restaurant = await tx.restaurant.findUnique({
          where: { id: restaurantId },
          select: {
            id: true,
            organizationId: true,
            defaultTurnTimeMinutes: true,
            acceptsReservations: true,
            reservationCutoffMinutes: true,
          },
        });
        if (!restaurant) throw new NotFoundException('Restaurant not found');
        if (opts.expectedOrganizationId && restaurant.organizationId !== opts.expectedOrganizationId) {
          throw new NotFoundException('Restaurant not found');
        }
        if (opts.enforceAcceptsReservations && !restaurant.acceptsReservations) {
          throw new ForbiddenException('This restaurant is not accepting reservations');
        }

        const durationMinutes = dto.durationMinutes ?? restaurant.defaultTurnTimeMinutes;

        // Snap the requested instant to the restaurant's slot grid + resolve the
        // matching bucket. Both throw on out-of-hours / unsupported sizes.
        const { reservedAt: snappedAt, bucket } = await this.availability.resolveSlotAndBucket(
          restaurantId,
          dto.partySize,
          reservedAt,
          tx,
        );
        // Online bookings close `reservationCutoffMinutes` before the slot.
        // Staff can still book late (phone calls, walk-ins).
        if (
          source === ReservationSource.STOREFRONT &&
          snappedAt.getTime() < Date.now() + restaurant.reservationCutoffMinutes * 60_000
        ) {
          throw new BadRequestException('That time is no longer available to book online');
        }
        await this.availability.assertSlotHasCapacity(restaurantId, bucket, snappedAt, tx);

        // Customer find-or-create by (org, phone). Mirrors dispatch.service.
        const customerId = await this.upsertCustomer(tx, restaurant.organizationId, {
          name: dto.customerName,
          phone: dto.customerPhone,
          email: dto.customerEmail,
        });

        return tx.reservation.create({
          data: {
            organizationId: restaurant.organizationId,
            restaurantId: restaurant.id,
            customerId,
            partySize: dto.partySize,
            reservedAt: snappedAt,
            durationMinutes,
            customerName: dto.customerName,
            customerPhone: dto.customerPhone,
            customerEmail: dto.customerEmail,
            notes: dto.notes,
            source,
          },
          include: { customer: { select: { id: true, firstName: true, lastName: true } } },
        });
      })
      .then(async (reservation) => {
        // Confirmation + 24h reminder fire outside the transaction so a Resend
        // outage or Redis hiccup can't roll the booking back.
        await this.email.sendReservationConfirmed(reservation.id);
        await this.email.scheduleReservationReminder(reservation.id, reservation.reservedAt);
        await this.realtime.emitReservationNew(reservation.id);
        return reservation;
      });
  }

  async listByRestaurant(
    restaurantId: string,
    organizationId: string,
    opts: { from?: Date; to?: Date; status?: ReservationStatus } = {},
  ) {
    await this.assertRestaurantBelongs(restaurantId, organizationId);
    return this.prisma.reservation.findMany({
      where: {
        restaurantId,
        ...(opts.status ? { status: opts.status } : {}),
        ...(opts.from || opts.to
          ? { reservedAt: { ...(opts.from ? { gte: opts.from } : {}), ...(opts.to ? { lte: opts.to } : {}) } }
          : {}),
      },
      orderBy: { reservedAt: 'asc' },
    });
  }

  async findOne(id: string, organizationId: string) {
    const reservation = await this.prisma.reservation.findFirst({
      where: { id, organizationId },
      include: { customer: true },
    });
    if (!reservation) throw new NotFoundException('Reservation not found');
    return reservation;
  }

  async update(id: string, organizationId: string, dto: UpdateReservationDto) {
    const existing = await this.prisma.reservation.findFirst({
      where: { id, organizationId },
    });
    if (!existing) throw new NotFoundException('Reservation not found');

    const data: Prisma.ReservationUpdateInput = {};
    let movedToCancelled = false;
    let movedAwayFromConfirmed = false;
    if (dto.status !== undefined && dto.status !== existing.status) {
      data.status = dto.status;
      if (dto.status === ReservationStatus.SEATED && !existing.seatedAt) {
        data.seatedAt = new Date();
      }
      if (dto.status === ReservationStatus.CANCELLED) {
        data.cancelledAt = new Date();
        data.cancellationReason = dto.cancellationReason ?? null;
        movedToCancelled = true;
      }
      if (existing.status === ReservationStatus.CONFIRMED) {
        movedAwayFromConfirmed = true;
      }
    }
    if (dto.notes !== undefined) data.notes = dto.notes;
    if (dto.reservedAt !== undefined) data.reservedAt = new Date(dto.reservedAt);
    if (dto.partySize !== undefined) data.partySize = dto.partySize;
    if (dto.durationMinutes !== undefined) data.durationMinutes = dto.durationMinutes;

    const updated = await this.prisma.reservation.update({ where: { id }, data });

    // Drop the pending reminder as soon as the reservation leaves CONFIRMED
    // (cancelled, seated, or no-show — none should be reminded).
    if (movedAwayFromConfirmed) {
      await this.email.cancelReservationReminder(id);
    }
    if (movedToCancelled) {
      await this.email.sendReservationCancelled(id);
    }

    return updated;
  }

  async cancel(id: string, organizationId: string, reason?: string) {
    return this.update(id, organizationId, {
      status: ReservationStatus.CANCELLED,
      cancellationReason: reason,
    });
  }

  // ─── Guest self-serve (signed manage link) ─────────────────────────────────

  /** What the manage page shows. Caller has already verified the token. */
  async findForGuest(id: string) {
    const reservation = await this.prisma.reservation.findUnique({
      where: { id },
      select: {
        id: true,
        restaurantId: true,
        partySize: true,
        reservedAt: true,
        durationMinutes: true,
        customerName: true,
        status: true,
        notes: true,
      },
    });
    if (!reservation) throw new NotFoundException('Reservation not found');
    return reservation;
  }

  /** Guest cancels online. Allowed any time before the slot starts. */
  async guestCancel(id: string) {
    const existing = await this.loadChangeableByGuest(id);
    const now = new Date();
    const updated = await this.prisma.reservation.update({
      where: { id: existing.id },
      data: {
        status: ReservationStatus.CANCELLED,
        cancelledAt: now,
        cancellationReason: 'Cancelled by guest online',
        guestChangedAt: now,
        acknowledgedAt: null,
        acknowledgedBy: null,
      },
    });
    await this.email.cancelReservationReminder(id);
    await this.email.sendReservationCancelled(id);
    await this.email.sendRestaurantReservationChange(id, 'CANCELLED');
    await this.realtime.emitReservationNew(id, 'CANCELLED');
    return updated;
  }

  /**
   * Guest moves their booking (time and/or party size). Same rules as a new
   * online booking — slot grid, party-size bucket, online cutoff, capacity —
   * except the reservation doesn't count against its own capacity.
   */
  async guestReschedule(id: string, input: { reservedAt: string; partySize: number }) {
    const existing = await this.loadChangeableByGuest(id);
    const requested = new Date(input.reservedAt);
    if (Number.isNaN(requested.getTime())) {
      throw new BadRequestException('reservedAt is not a valid date');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const restaurant = await tx.restaurant.findUniqueOrThrow({
        where: { id: existing.restaurantId },
        select: { acceptsReservations: true, reservationCutoffMinutes: true },
      });
      if (!restaurant.acceptsReservations) {
        throw new ForbiddenException('This restaurant is not accepting online changes — please call them');
      }
      const { reservedAt: snappedAt, bucket } = await this.availability.resolveSlotAndBucket(
        existing.restaurantId,
        input.partySize,
        requested,
        tx,
      );
      if (snappedAt.getTime() < Date.now() + restaurant.reservationCutoffMinutes * 60_000) {
        throw new BadRequestException('That time is no longer available to book online');
      }
      await this.availability.assertSlotHasCapacity(existing.restaurantId, bucket, snappedAt, tx, existing.id);
      return tx.reservation.update({
        where: { id: existing.id },
        data: {
          reservedAt: snappedAt,
          partySize: input.partySize,
          guestChangedAt: new Date(),
          acknowledgedAt: null,
          acknowledgedBy: null,
        },
      });
    });

    if (updated.reservedAt.getTime() !== existing.reservedAt.getTime()) {
      await this.email.cancelReservationReminder(id);
      await this.email.scheduleReservationReminder(id, updated.reservedAt);
    }
    await this.email.sendReservationUpdated(id);
    await this.email.sendRestaurantReservationChange(id, 'RESCHEDULED', {
      reservedAt: existing.reservedAt,
      partySize: existing.partySize,
    });
    await this.realtime.emitReservationNew(id, 'RESCHEDULED');
    return updated;
  }

  private async loadChangeableByGuest(id: string) {
    const existing = await this.prisma.reservation.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Reservation not found');
    if (existing.status !== ReservationStatus.CONFIRMED) {
      throw new BadRequestException('This reservation can no longer be changed online');
    }
    if (existing.reservedAt.getTime() <= Date.now()) {
      throw new BadRequestException('This reservation has already started — please call the restaurant');
    }
    return existing;
  }

  /**
   * Returns the customer's reservation history (id, joined on the Customer
   * row). Used by the Customer detail view on the dashboard.
   */
  async listByCustomer(customerId: string, organizationId: string) {
    return this.prisma.reservation.findMany({
      where: { customerId, organizationId },
      orderBy: { reservedAt: 'desc' },
      include: { restaurant: { select: { id: true, name: true } } },
    });
  }

  private async upsertCustomer(
    tx: Prisma.TransactionClient,
    organizationId: string,
    input: { name: string; phone: string; email?: string },
  ): Promise<string> {
    const [firstName, ...rest] = input.name.trim().split(/\s+/);
    const lastName = rest.join(' ') || null;
    const existing = await tx.customer.findUnique({
      where: { organizationId_phone: { organizationId, phone: input.phone } },
    });
    if (existing) {
      // Fill in email if the customer record didn't have one yet.
      if (input.email && !existing.email) {
        await tx.customer.update({ where: { id: existing.id }, data: { email: input.email } });
      }
      return existing.id;
    }
    const created = await tx.customer.create({
      data: {
        organizationId,
        phone: input.phone,
        email: input.email,
        firstName: firstName || 'Guest',
        lastName,
      },
    });
    return created.id;
  }

  private async assertRestaurantBelongs(restaurantId: string, organizationId: string) {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId },
      select: { id: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
  }
}
