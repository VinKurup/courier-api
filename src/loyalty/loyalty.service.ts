import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import { getOutOfStock } from 'src/pos/out-of-stock';
import { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import {
  LoyaltyEarnMode,
  LoyaltyTransactionReason,
  MenuItemStatus,
  Prisma,
  type LoyaltyProgram,
  type LoyaltyReward,
} from 'src/generated/prisma/client';
import { UpdateLoyaltyProgramDto } from './dto/update-program.dto';
import { UpdateLoyaltyRewardDto } from './dto/update-reward.dto';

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

export interface RedemptionQuote {
  rewardId: string;
  menuItemId: string;
  menuItemName: string;
  menuItem: { externalId: string | null; taxes: Prisma.JsonValue };
  pointCost: number;
}

export interface DraftReward {
  name: string;
  menuItemId: string;
  pointCost: number;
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
  earnMode: LoyaltyEarnMode;
  earnRatePointsPerDollar: number;
  earnPointsPerOrder: number;
  rewards: DraftReward[];
  riskFlags: string[];
  summary: string;
}

/**
 * Both a Prisma client and a transaction client expose the same model methods
 * we use. Accept either so this service can be called from a preview endpoint
 * (regular client) or inside the createOrder transaction.
 */
type PrismaLike = PrismaService | Prisma.TransactionClient;

const DRAFT_TTL_MS = 10 * 60 * 1000;
const DRAFT_KEY_PREFIX = 'loyalty-draft:';

type DraftValues = Omit<LoyaltyDraft, 'draftId' | 'organizationId' | 'summary'>;

interface RedemptionParams {
  customerId: string;
  rewardId: string;
  orderId: string;
  pointCost: number;
}

@Injectable()
export class LoyaltyService {
  private readonly logger = new Logger(LoyaltyService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly storefrontCache: StorefrontCacheService,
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

  async updateProgram(organizationId: string, dto: UpdateLoyaltyProgramDto): Promise<LoyaltyProgram> {
    const program = await this.prisma.loyaltyProgram.upsert({
      where: { organizationId },
      create: { organizationId, ...dto },
      update: dto,
    });
    // Only `isActive` surfaces in the storefront payload, but invalidating on
    // any program change is cheap and keeps this simple.
    await this.storefrontCache.invalidateOrg(organizationId);
    return program;
  }

  async listRewards(organizationId: string): Promise<LoyaltyReward[]> {
    const program = await this.getProgram(organizationId);
    return this.prisma.loyaltyReward.findMany({
      where: { programId: program.id },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
  }

  async updateReward(organizationId: string, rewardId: string, dto: UpdateLoyaltyRewardDto): Promise<LoyaltyReward> {
    const reward = await this.prisma.loyaltyReward.findUnique({
      where: { id: rewardId },
      include: { program: { select: { organizationId: true } } },
    });
    if (!reward || reward.program.organizationId !== organizationId) {
      throw new NotFoundException('Reward not found');
    }
    return this.prisma.loyaltyReward.update({
      where: { id: rewardId },
      data: dto,
    });
  }

  async deleteReward(organizationId: string, rewardId: string): Promise<void> {
    const reward = await this.prisma.loyaltyReward.findUnique({
      where: { id: rewardId },
      include: { program: { select: { organizationId: true } } },
    });
    if (!reward || reward.program.organizationId !== organizationId) {
      throw new NotFoundException('Reward not found');
    }
    await this.prisma.loyaltyReward.delete({ where: { id: rewardId } });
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
    return this.computeEarn(program, subtotalInCents);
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

    const points = this.computeEarn(program, params.subtotalInCents);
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

    this.logger.log(`Credited ${points} pt to customer ${params.customerId} for order ${params.orderId}`);
    return { pointsCredited: points, programActive: true };
  }

  /**
   * Reverse the loyalty earn for a fully-refunded order. Called only on FULL
   * refund — partial refunds keep the points for the portion that stuck, which
   * sidesteps proportional-clawback math we don't need yet.
   *
   * Closes the order→earn→refund→keep-points abuse path. Idempotent: once a
   * REFUND_REVERSAL row exists for the order, a replayed refund (e.g. our API
   * call + the charge.refunded webhook both firing) is a no-op. Guests and
   * inactive-program orders have no ORDER_EARN row and are skipped.
   *
   * The customer balance can legitimately go negative if those points were
   * already redeemed — that's a real debt and keeps balance == sum(ledger).
   */
  async reverseOrderEarn(orderId: string): Promise<void> {
    const points = await this.prisma.$transaction(async (tx) => {
      // Our own refund and Stripe's webhook for it can get here together. Holding the
      // order's row makes the second wait, so it sees the first one's reversal.
      await tx.$queryRaw`SELECT 1 FROM "Order" WHERE "id" = ${orderId} FOR NO KEY UPDATE`;

      const earns = await tx.loyaltyTransaction.findMany({
        where: { orderId, reason: LoyaltyTransactionReason.ORDER_EARN },
      });
      const points = earns.reduce((sum, e) => sum + e.delta, 0);
      if (points <= 0) return 0;

      const alreadyReversed = await tx.loyaltyTransaction.findFirst({
        where: { orderId, reason: LoyaltyTransactionReason.REFUND_REVERSAL },
      });
      if (alreadyReversed) return 0;

      const order = await tx.order.findUnique({
        where: { id: orderId },
        select: { customerId: true, subtotalInCents: true },
      });
      if (!order?.customerId) return 0;

      await tx.customer.update({
        where: { id: order.customerId },
        data: {
          loyaltyPoints: { decrement: points },
          totalSpentInCents: { decrement: order.subtotalInCents },
          totalOrders: { decrement: 1 },
        },
      });
      await tx.loyaltyTransaction.create({
        data: {
          customerId: order.customerId,
          delta: -points,
          reason: LoyaltyTransactionReason.REFUND_REVERSAL,
          orderId,
          note: 'Order refunded',
        },
      });
      return points;
    });

    if (points > 0) this.logger.log(`Reversed ${points} pt for refunded order ${orderId}`);
  }

  /**
   * Validate that a customer may redeem a reward on this order. Read-only —
   * used at order creation to fail fast. `subtotalInCents` is the PAID subtotal:
   * a reward must ride a real order, never be the whole cart. Pass a tx to run
   * inside the createOrder transaction.
   */
  async quoteRedemption(
    params: {
      organizationId: string;
      customerId: string;
      /** The signed-in shopper. Only they can spend the points on their row. */
      accountId?: string;
      rewardId: string;
      subtotalInCents: number;
    },
    tx: PrismaLike = this.prisma,
  ): Promise<RedemptionQuote> {
    if (params.subtotalInCents <= 0) {
      throw new BadRequestException('Add the reward to an order with at least one paid item.');
    }

    const program = await tx.loyaltyProgram.findUnique({ where: { organizationId: params.organizationId } });
    if (!program || !program.isActive) {
      throw new BadRequestException('The loyalty program is not active.');
    }

    const reward = await tx.loyaltyReward.findUnique({
      where: { id: params.rewardId },
      include: {
        program: { select: { organizationId: true } },
        menuItem: {
          select: { id: true, name: true, status: true, archivedAt: true, externalId: true, taxes: true },
        },
      },
    });
    if (!reward || reward.program.organizationId !== params.organizationId) {
      throw new BadRequestException('Reward not found.');
    }
    if (!reward.isActive) {
      throw new BadRequestException('This reward is no longer available.');
    }
    if (!reward.menuItem || reward.menuItem.status !== MenuItemStatus.ACTIVE || reward.menuItem.archivedAt) {
      throw new BadRequestException('This reward is currently unavailable.');
    }
    if (reward.menuItem.externalId) {
      const { dishIds } = await getOutOfStock(tx, { organizationId: params.organizationId });
      if (dishIds.includes(reward.menuItem.externalId)) {
        throw new BadRequestException('This reward is currently unavailable.');
      }
    }

    const customer = await tx.customer.findUnique({
      where: { id: params.customerId },
      select: { accountId: true, loyaltyPoints: true },
    });
    if (!customer?.accountId || customer.accountId !== params.accountId) {
      throw new BadRequestException('Sign in to redeem rewards.');
    }
    if (customer.loyaltyPoints < reward.pointCost) {
      throw new BadRequestException('Not enough points for this reward.');
    }

    return {
      rewardId: reward.id,
      menuItemId: reward.menuItem.id,
      menuItemName: reward.menuItem.name,
      menuItem: reward.menuItem,
      pointCost: reward.pointCost,
    };
  }

  /**
   * Debit points for a redeemed reward. Atomic: decrement the balance and write
   * the REDEMPTION ledger row in one transaction. Idempotent via the
   * `LoyaltyTransaction_orderId_redemption_key` partial unique index — a replayed
   * or concurrent webhook delivery raises P2002 on the second insert, which we
   * swallow, so points are never double-debited. Called from the
   * payment_intent.succeeded handler.
   */
  async applyRedemption(params: RedemptionParams): Promise<void> {
    try {
      await this.prisma.$transaction((tx) => this.applyRedemptionInTx(tx, params));
      this.logger.log(`Redeemed ${params.pointCost} pt from customer ${params.customerId} for order ${params.orderId}`);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.debug(`Redemption already applied for order ${params.orderId}; skipping`);
        return;
      }
      throw err;
    }
  }

  /** The debit itself, for callers that create the order in the same transaction. */
  async applyRedemptionInTx(tx: Prisma.TransactionClient, params: RedemptionParams): Promise<void> {
    await tx.customer.update({
      where: { id: params.customerId },
      data: { loyaltyPoints: { decrement: params.pointCost } },
    });
    await tx.loyaltyTransaction.create({
      data: {
        customerId: params.customerId,
        delta: -params.pointCost,
        reason: LoyaltyTransactionReason.REDEMPTION,
        orderId: params.orderId,
        rewardId: params.rewardId,
      },
    });
  }

  /**
   * Credit redeemed points back on a full refund / cancel-after-capture. Mirror
   * of reverseOrderEarn, but writes its own REDEMPTION_REVERSAL reason so it
   * never collides with the earn reversal on an order that had both. Idempotent
   * via the `LoyaltyTransaction_orderId_redemptionReversal_key` partial unique
   * index — a refund and the charge.refunded webhook can both call this; the
   * second insert raises P2002, swallowed as a no-op.
   */
  async reverseRedemption(orderId: string): Promise<void> {
    const redemption = await this.prisma.loyaltyTransaction.findFirst({
      where: { orderId, reason: LoyaltyTransactionReason.REDEMPTION },
    });
    if (!redemption) return;

    const points = -redemption.delta; // delta was negative; credit back the positive amount
    if (points <= 0) return;

    try {
      await this.prisma.$transaction([
        this.prisma.customer.update({
          where: { id: redemption.customerId },
          data: { loyaltyPoints: { increment: points } },
        }),
        this.prisma.loyaltyTransaction.create({
          data: {
            customerId: redemption.customerId,
            delta: points,
            reason: LoyaltyTransactionReason.REDEMPTION_REVERSAL,
            orderId,
            rewardId: redemption.rewardId,
            note: 'Order refunded',
          },
        }),
      ]);
      this.logger.log(`Reversed ${points} pt redemption for refunded order ${orderId}`);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.debug(`Redemption reversal already recorded for order ${orderId}; skipping`);
        return;
      }
      throw err;
    }
  }

  private computeEarn(program: LoyaltyProgram, subtotalInCents: number): number {
    if (program.earnMode === LoyaltyEarnMode.PER_ORDER) {
      return Math.max(0, program.earnPointsPerOrder);
    }
    const dollars = Math.floor(subtotalInCents / 100);
    return Math.max(0, dollars * program.earnRatePointsPerDollar);
  }

  // ─── Draft staging (used by the magic composer) ───────────────────────────

  async createDraft(organizationId: string, values: DraftValues): Promise<LoyaltyDraft> {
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
    if (!('earnMode' in draft) || !('rewards' in draft) || !Array.isArray(draft.rewards)) {
      await this.cache.del(DRAFT_KEY_PREFIX + draftId);
      return null;
    }
    if (draft.organizationId !== organizationId) {
      throw new ForbiddenException('Draft does not belong to this organization');
    }
    return draft;
  }

  /**
   * Look up the cached draft and apply it: update the program row, then
   * sync rewards (create new, update existing pointCost/name, delete missing).
   * Reward identity = (menuItemId) within a program — that's what lets the
   * operator inline-edit a row between drafts without losing the edit when
   * they tweak via composer.
   */
  async confirmDraft(draftId: string, organizationId: string): Promise<LoyaltyProgram> {
    const draft = await this.getDraft(draftId, organizationId);
    if (!draft) throw new NotFoundException('Draft not found or expired');

    const program = await this.getProgram(organizationId);
    const existingRewards = await this.prisma.loyaltyReward.findMany({
      where: { programId: program.id },
    });

    const draftByMenuItem = new Map(draft.rewards.map((r) => [r.menuItemId, r]));
    const existingByMenuItem = new Map(
      existingRewards.filter((r) => r.menuItemId !== null).map((r) => [r.menuItemId!, r]),
    );

    const toDelete = existingRewards.filter((r) => r.menuItemId === null || !draftByMenuItem.has(r.menuItemId));
    const toUpdate: Array<{ id: string; data: { name: string; pointCost: number } }> = [];
    const toCreate: DraftReward[] = [];
    for (const draftReward of draft.rewards) {
      const match = existingByMenuItem.get(draftReward.menuItemId);
      if (match) {
        if (match.name !== draftReward.name || match.pointCost !== draftReward.pointCost) {
          toUpdate.push({
            id: match.id,
            data: { name: draftReward.name, pointCost: draftReward.pointCost },
          });
        }
      } else {
        toCreate.push(draftReward);
      }
    }

    await this.prisma.$transaction([
      this.prisma.loyaltyProgram.update({
        where: { organizationId },
        data: {
          name: draft.name,
          isActive: draft.isActive,
          earnMode: draft.earnMode,
          earnRatePointsPerDollar: draft.earnRatePointsPerDollar,
          earnPointsPerOrder: draft.earnPointsPerOrder,
        },
      }),
      ...toDelete.map((r) => this.prisma.loyaltyReward.delete({ where: { id: r.id } })),
      ...toUpdate.map((u) => this.prisma.loyaltyReward.update({ where: { id: u.id }, data: u.data })),
      ...toCreate.map((c) =>
        this.prisma.loyaltyReward.create({
          data: {
            programId: program.id,
            name: c.name,
            menuItemId: c.menuItemId,
            pointCost: c.pointCost,
          },
        }),
      ),
    ]);

    await this.cache.del(DRAFT_KEY_PREFIX + draftId);
    await this.storefrontCache.invalidateOrg(organizationId);
    return this.prisma.loyaltyProgram.findUniqueOrThrow({ where: { organizationId } });
  }

  private generateDraftId(): string {
    return `ld_${randomBytes(8).toString('hex')}`;
  }

  private summarize(v: DraftValues): string {
    const earnPart =
      v.earnMode === LoyaltyEarnMode.PER_ORDER
        ? `${v.earnPointsPerOrder} pt/order`
        : `${v.earnRatePointsPerDollar} pt/$1`;
    const rewardCount = v.rewards.length;
    const rewardsPart = rewardCount === 0 ? 'no rewards' : `${rewardCount} reward${rewardCount === 1 ? '' : 's'}`;
    const status = v.isActive ? 'active' : 'off';
    return `${v.name} — ${status} · ${earnPart} · ${rewardsPart}`;
  }
}
