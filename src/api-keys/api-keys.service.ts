import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { ApiKey, Organization, Prisma, Operator } from 'src/generated/prisma/client';

const KEY_PREFIX = 'sk_';

function hashKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('hex');
}

function generateRawKey(): string {
  return KEY_PREFIX + randomBytes(32).toString('hex');
}

@Injectable()
export class ApiKeysService {
  constructor(private prisma: PrismaService) {}

  async create(
    organizationId: string,
    createdById: string,
    restaurantId?: string,
  ): Promise<ApiKey & { rawKey: string }> {
    const rawKey = generateRawKey();
    const hashedKey = hashKey(rawKey);
    const prefix = rawKey.slice(0, 12) + '...';

    const apiKey = await this.prisma.apiKey.create({
      data: {
        prefix,
        hashedKey,
        organizationId,
        createdById,
        restaurantId,
      },
    });

    return { ...apiKey, rawKey };
  }

  /** Key for one restaurant's point of sale. It only works on the /pos routes. */
  async createPosKey(
    organizationId: string,
    createdById: string,
    restaurantId: string,
  ): Promise<ApiKey & { rawKey: string }> {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId },
      select: { id: true },
    });
    if (!restaurant) throw new NotFoundException('Restaurant not found');
    return this.create(organizationId, createdById, restaurant.id);
  }

  async findOne(id: string, organizationId: string): Promise<ApiKey | null> {
    return this.prisma.apiKey.findUnique({ where: { id, organizationId } });
  }

  async findAll(organizationId: string): Promise<ApiKey[]> {
    return this.prisma.apiKey.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async remove(where: Prisma.ApiKeyWhereUniqueInput): Promise<ApiKey> {
    return this.prisma.apiKey.delete({ where });
  }

  async validate(rawKey: string): Promise<ApiKey & { organization: Organization; createdBy: Operator }> {
    const hashedKey = hashKey(rawKey);

    const apiKey = await this.prisma.apiKey.findUnique({
      where: { hashedKey },
      include: { organization: true, createdBy: true },
    });

    // A POS key must never work as an org admin.
    if (!apiKey || apiKey.restaurantId) {
      throw new UnauthorizedException('Invalid API key');
    }

    return apiKey;
  }

  /** Returns the restaurant a POS key belongs to. Not cached, so deleting a key cuts it off immediately. */
  async validatePosKey(rawKey: string): Promise<string> {
    const apiKey = await this.prisma.apiKey.findUnique({
      where: { hashedKey: hashKey(rawKey) },
      select: { restaurantId: true },
    });
    if (!apiKey?.restaurantId) throw new UnauthorizedException('Invalid key');
    return apiKey.restaurantId;
  }
}
