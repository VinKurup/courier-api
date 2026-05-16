import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateTableDto, UpdateTableDto } from './dto/create-table.dto';

@Injectable()
export class TablesService {
  constructor(private prisma: PrismaService) {}

  async listByRestaurant(restaurantId: string, organizationId: string) {
    // Org scoping enforced via the parent restaurant lookup in the controller.
    return this.prisma.table.findMany({
      where: { restaurantId, restaurant: { organizationId } },
      orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async create(restaurantId: string, organizationId: string, dto: CreateTableDto) {
    await this.assertRestaurantBelongs(restaurantId, organizationId);
    return this.prisma.table.create({
      data: {
        restaurantId,
        name: dto.name,
        seats: dto.seats,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async update(id: string, organizationId: string, dto: UpdateTableDto) {
    const existing = await this.prisma.table.findFirst({
      where: { id, restaurant: { organizationId } },
    });
    if (!existing) throw new NotFoundException('Table not found');
    return this.prisma.table.update({ where: { id }, data: dto });
  }

  // Soft-disable instead of physical delete so reservations keep their FK.
  async deactivate(id: string, organizationId: string) {
    const existing = await this.prisma.table.findFirst({
      where: { id, restaurant: { organizationId } },
    });
    if (!existing) throw new NotFoundException('Table not found');
    return this.prisma.table.update({ where: { id }, data: { isActive: false } });
  }

  private async assertRestaurantBelongs(restaurantId: string, organizationId: string) {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId },
      select: { id: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
  }
}
