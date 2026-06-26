import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';

export type HeartbeatTrigger =
  | { kind: 'coupon_expiry'; couponCode: string; detail: string }
  | { kind: 'new_item'; itemName: string; detail: string };

const EXPIRY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const NEW_ITEM_WINDOW_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class HeartbeatTriggerService {
  constructor(private readonly prisma: PrismaService) {}

  async detect(organizationId: string, now: Date = new Date()): Promise<HeartbeatTrigger | null> {
    const soon = new Date(now.getTime() + EXPIRY_WINDOW_MS);
    const coupon = await this.prisma.coupon.findFirst({
      where: { organizationId, isActive: true, expiresAt: { gte: now, lte: soon } },
      orderBy: { expiresAt: 'asc' },
      select: { code: true, description: true },
    });
    if (coupon) {
      return { kind: 'coupon_expiry', couponCode: coupon.code, detail: coupon.description ?? `Deal ${coupon.code} ending soon` };
    }

    const dayAgo = new Date(now.getTime() - NEW_ITEM_WINDOW_MS);
    const item = await this.prisma.menuItem.findFirst({
      where: { organizationId, archivedAt: null, createdAt: { gte: dayAgo } },
      orderBy: { createdAt: 'desc' },
      select: { name: true },
    });
    if (item) {
      return { kind: 'new_item', itemName: item.name, detail: `New on the menu: ${item.name}` };
    }

    return null;
  }
}
