import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { AttributionRef, AttributionTokenService } from './attribution-token.service';

const TTL_SECONDS = 30 * 24 * 60 * 60; // 30-day token lifetime — the only attribution "window"

export interface CampaignFunnel {
  campaignKey: string;
  sent: number;
  tapped: number;
  ordered: number;
  revenueInCents: number;
  createdAt: Date;
}

@Injectable()
export class AttributionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: AttributionTokenService,
  ) {}

  async createCampaign(
    organizationId: string,
    campaignKey: string,
    host: string,
    recipients: { customerId: string }[],
  ): Promise<{ customerId: string; link: string }[]> {
    if (recipients.length) {
      await this.prisma.attributionEvent.createMany({
        data: recipients.map((r) => ({ organizationId, campaignKey, customerId: r.customerId })),
        skipDuplicates: true,
      });
    }
    return recipients.map((r) => ({
      customerId: r.customerId,
      link: this.buildLink(host, { organizationId, campaignKey, customerId: r.customerId }),
    }));
  }

  buildLink(host: string, ref: AttributionRef): string {
    const token = this.tokens.sign(ref, { expiresInSeconds: TTL_SECONDS });
    return `https://${host}/?t=${encodeURIComponent(token)}`;
  }

  async recordTap(token: string): Promise<boolean> {
    const ref = this.tokens.verify(token);
    if (!ref) return false;
    await this.prisma.attributionEvent.updateMany({
      where: { organizationId: ref.organizationId, campaignKey: ref.campaignKey, customerId: ref.customerId, tappedAt: null },
      data: { tappedAt: new Date() },
    });
    return true;
  }

  async recordConversion(token: string, orderId: string, valueInCents: number): Promise<boolean> {
    const ref = this.tokens.verify(token);
    if (!ref) return false;
    await this.prisma.attributionEvent.updateMany({
      where: { organizationId: ref.organizationId, campaignKey: ref.campaignKey, customerId: ref.customerId, orderId: null },
      data: { orderId, convertedValueInCents: valueInCents },
    });
    return true;
  }

  async campaignFunnels(organizationId: string): Promise<CampaignFunnel[]> {
    const rows = await this.prisma.attributionEvent.findMany({
      where: { organizationId },
      select: { campaignKey: true, tappedAt: true, orderId: true, convertedValueInCents: true, createdAt: true },
    });
    const map = new Map<string, CampaignFunnel>();
    for (const r of rows) {
      let f = map.get(r.campaignKey);
      if (!f) {
        f = { campaignKey: r.campaignKey, sent: 0, tapped: 0, ordered: 0, revenueInCents: 0, createdAt: r.createdAt };
        map.set(r.campaignKey, f);
      }
      f.sent += 1;
      if (r.tappedAt) f.tapped += 1;
      if (r.orderId) {
        f.ordered += 1;
        f.revenueInCents += r.convertedValueInCents ?? 0;
      }
      if (r.createdAt < f.createdAt) f.createdAt = r.createdAt;
    }
    return [...map.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }
}
