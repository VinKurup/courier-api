import { ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import type { LoyaltyProgram } from 'src/generated/prisma/client';
import { UpdateLoyaltyProgramDto } from './dto/update-program.dto';

export interface CreditEarnParams {
  organizationId: string;
  customerId: string;
  orderId: string;
  subtotalInCents: number;
}

export interface CreditEarnResult {
  pointsCredited: number;
  programActive: boolean;
}

/**
 * The shape the composer stages and the operator confirms. Mirrors the
 * promo composer pattern — operator never tampers with field values; the
 * confirm payload carries only a draftId.
 */
export interface LoyaltyDraft {
  draftId: string;
  organizationId: string;
  name: string;
  isActive: boolean;
  earnRatePointsPerDollar: number;
  redemptionRateCentsPerPoint: number;
  minRedemptionPoints: number;
  summary: string;
}

const DRAFT_TTL_MS = 10 * 60 * 1000;
const DRAFT_KEY_PREFIX = 'loyalty-draft:';

@Injectable()
export class LoyaltyService {
  private readonly logger = new Logger(LoyaltyService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  /**
   * Find-or-create the program row for an organization. Returns an inactive
   * default if no row exists yet — the dashboard surfaces this as "off" and
   * the operator opts in by toggling isActive.
   */
  async getProgram(organizationId: string): Promise<LoyaltyProgram> {
    const existing = await this.prisma.loyaltyProgram.findUnique({
      where: { organizationId },
    });
    if (existing) return existing;
    return this.prisma.loyaltyProgram.create({
      data: { organizationId },
    });
  }

  async updateProgram(
    organizationId: string,
    dto: UpdateLoyaltyProgramDto,
  ): Promise<LoyaltyProgram> {
    return this.prisma.loyaltyProgram.upsert({
      where: { organizationId },
      create: { organizationId, ...dto },
      update: dto,
    });
  }

  /**
   * Read-only preview of how many points an order would earn under the
   * current program. Returns 0 if the program is inactive. Used by the
   * order-confirmed email to show "you'll earn N points" without waiting
   * for fulfillment.
   */
  async previewEarn(organizationId: string, subtotalInCents: number): Promise<number> {
    const program = await this.getProgram(organizationId);
    if (!program.isActive) return 0;
    const dollars = Math.floor(subtotalInCents / 100);
    return Math.max(0, dollars * program.earnRatePointsPerDollar);
  }

  /**
   * Credit points for a delivered order. Atomic: increments the customer
   * balance and writes a ledger row in one transaction, so the running
   * balance always reconciles with the sum of transactions.
   *
   * Returns 0 points if the program is inactive or no points would accrue.
   * Caller is responsible for skipping guests (no Customer row).
   */
  async creditOrderEarn(params: CreditEarnParams): Promise<CreditEarnResult> {
    const program = await this.getProgram(params.organizationId);
    if (!program.isActive) return { pointsCredited: 0, programActive: false };

    const dollars = Math.floor(params.subtotalInCents / 100);
    const points = dollars * program.earnRatePointsPerDollar;
    if (points <= 0) return { pointsCredited: 0, programActive: true };

    await this.prisma.$transaction([
      this.prisma.customer.update({
        where: { id: params.customerId },
        data: { loyaltyPoints: { increment: points } },
      }),
      this.prisma.loyaltyTransaction.create({
        data: {
          customerId: params.customerId,
          delta: points,
          reason: 'ORDER_EARN',
          orderId: params.orderId,
        },
      }),
    ]);

    this.logger.log(
      `Credited ${points} pt to customer ${params.customerId} for order ${params.orderId}`,
    );
    return { pointsCredited: points, programActive: true };
  }

  // ─── Draft staging (used by the magic composer) ───────────────────────────

  async createDraft(
    organizationId: string,
    values: Omit<LoyaltyDraft, 'draftId' | 'organizationId' | 'summary'>,
  ): Promise<LoyaltyDraft> {
    const draft: LoyaltyDraft = {
      draftId: this.generateDraftId(),
      organizationId,
      ...values,
      summary: this.summarize(values),
    };
    await this.cache.set(DRAFT_KEY_PREFIX + draft.draftId, draft, DRAFT_TTL_MS);
    return draft;
  }

  async getDraft(draftId: string, organizationId: string): Promise<LoyaltyDraft | null> {
    const draft = await this.cache.get<LoyaltyDraft>(DRAFT_KEY_PREFIX + draftId);
    if (!draft) return null;
    if (draft.organizationId !== organizationId) {
      throw new ForbiddenException('Draft does not belong to this organization');
    }
    return draft;
  }

  /**
   * Look up the cached draft and apply it as the program config. The confirm
   * payload only carries the draftId — the operator can't tamper with values
   * between preview and write.
   */
  async confirmDraft(draftId: string, organizationId: string): Promise<LoyaltyProgram> {
    const draft = await this.getDraft(draftId, organizationId);
    if (!draft) throw new NotFoundException('Draft not found or expired');

    const updated = await this.prisma.loyaltyProgram.upsert({
      where: { organizationId },
      create: {
        organizationId,
        name: draft.name,
        isActive: draft.isActive,
        earnRatePointsPerDollar: draft.earnRatePointsPerDollar,
        redemptionRateCentsPerPoint: draft.redemptionRateCentsPerPoint,
        minRedemptionPoints: draft.minRedemptionPoints,
      },
      update: {
        name: draft.name,
        isActive: draft.isActive,
        earnRatePointsPerDollar: draft.earnRatePointsPerDollar,
        redemptionRateCentsPerPoint: draft.redemptionRateCentsPerPoint,
        minRedemptionPoints: draft.minRedemptionPoints,
      },
    });
    await this.cache.del(DRAFT_KEY_PREFIX + draftId);
    return updated;
  }

  private generateDraftId(): string {
    return `ld_${randomBytes(8).toString('hex')}`;
  }

  private summarize(v: Omit<LoyaltyDraft, 'draftId' | 'organizationId' | 'summary'>): string {
    const earnPart = `${v.earnRatePointsPerDollar} pt/$1`;
    const redeemValueCents = 100 * v.redemptionRateCentsPerPoint;
    const redeemPart = `100 pt = $${(redeemValueCents / 100).toFixed(2)}`;
    const minPart = `min ${v.minRedemptionPoints} to redeem`;
    const status = v.isActive ? 'active' : 'off';
    return `${v.name} — ${status} · ${earnPart} · ${redeemPart} · ${minPart}`;
  }
}
