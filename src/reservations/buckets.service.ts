import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { ReplaceBucketsDto, UpdateReservationSettingsDto } from './dto/bucket.dto';

@Injectable()
export class BucketsService {
  constructor(private prisma: PrismaService) {}

  async list(restaurantId: string, organizationId: string) {
    await this.assertRestaurantBelongs(restaurantId, organizationId);
    return this.prisma.reservationBucket.findMany({
      where: { restaurantId },
      orderBy: [{ sortOrder: 'asc' }, { minPartySize: 'asc' }],
    });
  }

  /**
   * Replace the entire bucket set for a restaurant atomically. Validates that
   * ranges don't overlap before writing — operators are unlikely to land in
   * a half-written state through normal UI flow, but the constraint matters
   * for capacity correctness.
   */
  async replace(restaurantId: string, organizationId: string, dto: ReplaceBucketsDto) {
    await this.assertRestaurantBelongs(restaurantId, organizationId);
    this.validateNonOverlapping(dto);

    return this.prisma.$transaction(async (tx) => {
      await tx.reservationBucket.deleteMany({ where: { restaurantId } });
      if (dto.buckets.length === 0) return [];
      await tx.reservationBucket.createMany({
        data: dto.buckets.map((b, i) => ({
          restaurantId,
          label: b.label,
          minPartySize: b.minPartySize,
          maxPartySize: b.maxPartySize,
          capacityPerWindow: b.capacityPerWindow,
          sortOrder: b.sortOrder ?? i,
        })),
      });
      return tx.reservationBucket.findMany({
        where: { restaurantId },
        orderBy: [{ sortOrder: 'asc' }, { minPartySize: 'asc' }],
      });
    });
  }

  async updateSettings(restaurantId: string, organizationId: string, dto: UpdateReservationSettingsDto) {
    await this.assertRestaurantBelongs(restaurantId, organizationId);
    return this.prisma.restaurant.update({
      where: { id: restaurantId },
      data: {
        ...(dto.reservationWindowMinutes !== undefined
          ? { reservationWindowMinutes: dto.reservationWindowMinutes }
          : {}),
        ...(dto.defaultTurnTimeMinutes !== undefined ? { defaultTurnTimeMinutes: dto.defaultTurnTimeMinutes } : {}),
        ...(dto.reservationCutoffMinutes !== undefined
          ? { reservationCutoffMinutes: dto.reservationCutoffMinutes }
          : {}),
        ...(dto.acceptsReservations !== undefined ? { acceptsReservations: dto.acceptsReservations } : {}),
      },
      select: {
        reservationWindowMinutes: true,
        defaultTurnTimeMinutes: true,
        reservationCutoffMinutes: true,
        acceptsReservations: true,
      },
    });
  }

  private validateNonOverlapping(dto: ReplaceBucketsDto) {
    const sorted = [...dto.buckets].sort((a, b) => a.minPartySize - b.minPartySize);
    for (const b of sorted) {
      if (b.minPartySize > b.maxPartySize) {
        throw new BadRequestException(`Bucket "${b.label}" has minPartySize > maxPartySize`);
      }
    }
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].minPartySize <= sorted[i - 1].maxPartySize) {
        throw new BadRequestException(
          `Buckets "${sorted[i - 1].label}" and "${sorted[i].label}" overlap on party size`,
        );
      }
    }
  }

  private async assertRestaurantBelongs(restaurantId: string, organizationId: string) {
    const r = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId },
      select: { id: true },
    });
    if (!r) throw new NotFoundException('Restaurant not found');
  }
}
