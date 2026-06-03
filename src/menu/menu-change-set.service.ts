import { Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import type { Prisma } from 'src/generated/prisma/client';

/** Spec parks longer than coupons' 10 min: a half-built menu set shouldn't expire mid-review. */
const CHANGESET_TTL_MS = 30 * 60 * 1000;
const CHANGESET_KEY_PREFIX = 'menu-change-set:';

export type MenuChangeOpType = 'createItem' | 'updateItem';

export interface MenuChangeOp {
  opId: string;
  type: MenuChangeOpType;
  /** The originating tool args, applied verbatim on confirm. */
  args: Record<string, unknown>;
  /** Human-readable label for the pending row, e.g. 'Add "Margherita Pizza" ($14.00)'. */
  summary: string;
}

export interface MenuChangeSet {
  changeSetId: string;
  organizationId: string;
  ops: MenuChangeOp[];
  updatedAt: string;
}

export interface AppendOpInput {
  type: MenuChangeOpType;
  args: Record<string, unknown>;
  summary: string;
}

@Injectable()
export class MenuChangeSetService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private key(organizationId: string): string {
    return CHANGESET_KEY_PREFIX + organizationId;
  }

  private generateId(): string {
    return randomBytes(12).toString('hex');
  }

  async getActive(organizationId: string): Promise<MenuChangeSet | null> {
    return (await this.cache.get<MenuChangeSet>(this.key(organizationId))) ?? null;
  }

  async appendOp(organizationId: string, input: AppendOpInput): Promise<MenuChangeSet> {
    const set: MenuChangeSet = (await this.getActive(organizationId)) ?? {
      changeSetId: this.generateId(),
      organizationId,
      ops: [],
      updatedAt: new Date().toISOString(),
    };
    set.ops.push({
      opId: this.generateId(),
      type: input.type,
      args: input.args,
      summary: input.summary,
    });
    set.updatedAt = new Date().toISOString();
    await this.cache.set(this.key(organizationId), set, CHANGESET_TTL_MS);
    return set;
  }

  async discard(organizationId: string): Promise<void> {
    await this.cache.del(this.key(organizationId));
  }

  async confirm(organizationId: string): Promise<{ applied: number }> {
    const set = await this.getActive(organizationId);
    if (!set || set.ops.length === 0) {
      throw new UnprocessableEntityException('No pending menu changes to confirm');
    }
    await this.prisma.$transaction(async (tx) => {
      for (const op of set.ops) {
        await this.applyOp(tx, organizationId, op);
      }
    });
    await this.cache.del(this.key(organizationId));
    return { applied: set.ops.length };
  }

  private async applyOp(
    tx: Prisma.TransactionClient,
    organizationId: string,
    op: MenuChangeOp,
  ): Promise<void> {
    const a = op.args;
    if (op.type === 'createItem') {
      const categoryIds = (a.category_ids as string[]) ?? [];
      const modifierGroupIds = (a.modifier_group_ids as string[]) ?? [];
      await tx.menuItem.create({
        data: {
          organizationId,
          name: a.name as string,
          description: (a.description as string) ?? null,
          priceInCents: Number(a.price_in_cents),
          imageUrl: (a.image_url as string) ?? null,
          tags: (a.tags as string[]) ?? [],
          calories: a.calories != null ? Number(a.calories) : null,
          prepTimeMin: a.prep_time_min != null ? Number(a.prep_time_min) : null,
          taxRatePercent: Number(a.tax_rate_percent) || 0,
          categories: { create: categoryIds.map((cid, i) => ({ categoryId: cid, sortOrder: i })) },
          modifierGroups: { create: modifierGroupIds.map((gid, i) => ({ groupId: gid, sortOrder: i })) },
        },
      });
      return;
    }
    if (op.type === 'updateItem') {
      const item = await tx.menuItem.findFirst({
        where: { id: a.item_id as string, organizationId },
      });
      if (!item) {
        throw new NotFoundException(`Item ${a.item_id as string} no longer exists`);
      }
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.description !== undefined) data.description = a.description;
      if (a.price_in_cents !== undefined) data.priceInCents = Number(a.price_in_cents);
      if (a.image_url !== undefined) data.imageUrl = a.image_url;
      if (a.status !== undefined) {
        data.status = a.status;
        if (a.status === 'ARCHIVED') data.archivedAt = new Date();
        if (a.status === 'ACTIVE') data.archivedAt = null;
      }
      if (a.tags !== undefined) data.tags = a.tags;
      if (a.calories !== undefined) data.calories = Number(a.calories);
      if (a.prep_time_min !== undefined) data.prepTimeMin = Number(a.prep_time_min);
      if (a.tax_rate_percent !== undefined) data.taxRatePercent = Number(a.tax_rate_percent);
      await tx.menuItem.update({ where: { id: item.id }, data });
      return;
    }
    throw new Error(`Unhandled menu change op type: ${(op as MenuChangeOp).type}`);
  }
}
