import { Controller, Get, Post, Body, Param, Query, NotFoundException, ForbiddenException } from '@nestjs/common';
import { Public } from 'src/auth/public.decorator';
import { ReservationSource } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReservationsService } from './reservations.service';
import { AvailabilityService } from './availability.service';
import { CreatePublicReservationDto } from './dto/create-reservation.dto';
import { AvailabilityQueryDto } from './dto/availability-query.dto';
import { GuestRescheduleDto, GuestTokenDto } from './dto/guest-manage.dto';
import { verifyReservationToken } from './reservation-token';

/**
 * Public, slug-based endpoints for the storefront booking flow. Mirrors the
 * shape of the public menu endpoints in RestaurantsController. No auth — the
 * global ThrottlerGuard provides basic rate limiting.
 */
@Controller('storefront/:slug')
export class PublicReservationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reservations: ReservationsService,
    private readonly availability: AvailabilityService,
  ) {}

  @Get('reservation-buckets')
  @Public()
  async getBuckets(@Param('slug') slug: string) {
    const restaurant = await this.findBookableBySlug(slug);
    const buckets = await this.prisma.reservationBucket.findMany({
      where: { restaurantId: restaurant.id },
      orderBy: [{ sortOrder: 'asc' }, { minPartySize: 'asc' }],
      select: { label: true, minPartySize: true, maxPartySize: true },
    });
    return { buckets };
  }

  @Get('availability')
  @Public()
  async getAvailability(@Param('slug') slug: string, @Query() q: AvailabilityQueryDto) {
    const restaurant = await this.findBookableBySlug(slug);
    return this.availability.getAvailability(restaurant.id, q.date, q.partySize);
  }

  @Post('reservations')
  @Public()
  async book(@Param('slug') slug: string, @Body() dto: CreatePublicReservationDto) {
    const restaurant = await this.findBookableBySlug(slug);
    return this.reservations.create(restaurant.id, dto, ReservationSource.STOREFRONT, {
      enforceAcceptsReservations: true,
    });
  }

  // ─── Guest self-serve via the signed manage link ───────────────────────────
  // The token is the credential. It must also belong to this storefront's
  // restaurant, so a link only works on the restaurant that issued it.
  // Cancel works even if the restaurant has since turned off reservations.

  @Get('reservations/manage')
  @Public()
  async getForGuest(@Param('slug') slug: string, @Query('t') t: string) {
    const id = await this.resolveGuestReservation(slug, t);
    return this.reservations.findForGuest(id);
  }

  @Post('reservations/manage/cancel')
  @Public()
  async guestCancel(@Param('slug') slug: string, @Body() dto: GuestTokenDto) {
    const id = await this.resolveGuestReservation(slug, dto.t);
    return this.reservations.guestCancel(id);
  }

  @Post('reservations/manage/reschedule')
  @Public()
  async guestReschedule(@Param('slug') slug: string, @Body() dto: GuestRescheduleDto) {
    const id = await this.resolveGuestReservation(slug, dto.t);
    return this.reservations.guestReschedule(id, { reservedAt: dto.reservedAt, partySize: dto.partySize });
  }

  /** Verify the token and that it belongs to this slug's restaurant. 404 for every failure (no oracle). */
  private async resolveGuestReservation(slug: string, token: string | undefined): Promise<string> {
    const secret = process.env.RESERVATION_TOKEN_SECRET;
    const id = secret && token ? verifyReservationToken(token, secret) : null;
    if (!id) throw new NotFoundException('This link is invalid or has expired');
    const match = await this.prisma.reservation.findFirst({
      where: { id, restaurant: { slug, isActive: true } },
      select: { id: true },
    });
    if (!match) throw new NotFoundException('This link is invalid or has expired');
    return match.id;
  }

  private async findBookableBySlug(slug: string) {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { slug, isActive: true },
      select: { id: true, acceptsReservations: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    if (!restaurant.acceptsReservations) {
      throw new ForbiddenException('This restaurant is not accepting reservations');
    }
    return restaurant;
  }
}
