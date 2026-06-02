import { Controller, Get, Post, Body, Param, Query, NotFoundException, ForbiddenException } from '@nestjs/common';
import { Public } from 'src/auth/public.decorator';
import { ReservationSource } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReservationsService } from './reservations.service';
import { AvailabilityService } from './availability.service';
import { CreatePublicReservationDto } from './dto/create-reservation.dto';
import { AvailabilityQueryDto } from './dto/availability-query.dto';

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
