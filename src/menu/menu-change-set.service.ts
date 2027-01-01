import { Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { randomBytes } from 'node:crypto';
import { PrismaService } from 'src/prisma/prisma.service';
import type { Prisma } from 'src/generated/prisma/client';
import { StorefrontCacheService } from 'src/storefronts/storefront-cache.service';
import { assertMenuEditable, onlyPhotoOrDescription } from './menu-lock';
import { assertMenuRefs } from './menu-refs';
import { validateAvailabilityWindow } from './menu-availability';

/** Spec parks longer than coupons' 10 min: a half-built menu set shouldn't expire mid-review. */
const CHANGESET_TTL_MS = 30 * 60 * 1000;
const CHANGESET_KEY_PREFIX = 'menu-change-set:';

export type MenuChangeOpType =
  | 'createItem'
  | 'updateItem'
  | 'createCategory'
  | 'updateCategory'
  | 'deleteCategory'
  | 'assignItemToCategories'
  | 'createModifierGroup'
  | 'updateModifierGroup'
  | 'deleteModifierGroup'
  | 'addModifier'
  | 'updateModifier'
  | 'removeModifier'
  | 'attachModifierGroupToItems'
  | 'detachModifierGroupFromItems';

export interface MenuChangeOp {
  opId: string;
  type: MenuChangeOpType;
  /** The originating tool args, applied verbatim on confirm. */
  args: Record<string, unknown>;
  /** Human-readable label for the pending row, e.g. 'Add "Margherita Pizza" ($14.00)'. */
  summary: string;
  /** For create ops: the temp id later ops reference; resolved to a real id on confirm. */
  tempId?: string;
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
  /** For create ops: the temp id later ops reference; resolved to a real id on confirm. */
  tempId?: string;
}

@Injectable()
export class MenuChangeSetService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly storefrontCache: StorefrontCacheService,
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
      tempId: input.tempId,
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
    const isUpdate = (op: MenuChangeOp) => op.type === 'updateItem' || op.type === 'updateCategory';
    if (!set.ops.every((op) => isUpdate(op) && onlyPhotoOrDescription(op.args))) {
      await assertMenuEditable(this.prisma, organizationId);
    }
    await this.prisma.$transaction(async (tx) => {
      const idMap = new Map<string, string>();
      for (const op of set.ops) {
        await this.applyOp(tx, organizationId, op, idMap);
      }
    });
    await this.cache.del(this.key(organizationId));
    await this.storefrontCache.invalidateOrg(organizationId);
    return { applied: set.ops.length };
  }

  /** Mint a temp id a staging create-tool returns for later ops to reference. */
  newTempId(): string {
    return 'tmp_' + randomBytes(6).toString('hex');
  }

  /** The tmp_ ids in `ids` that don't correspond to a staged create op of `type`. */
  unresolvedTempRefs(set: MenuChangeSet | null, ids: string[], type: MenuChangeOpType): string[] {
    return ids.filter(
      (id) => id.startsWith('tmp_') && !(set?.ops.some((o) => o.tempId === id && o.type === type) ?? false),
    );
  }

  private resolveId(idMap: Map<string, string>, id: string): string {
    return idMap.get(id) ?? id;
  }

  private async applyOp(
    tx: Prisma.TransactionClient,
    organizationId: string,
    op: MenuChangeOp,
    idMap: Map<string, string>,
  ): Promise<void> {
    const a = op.args;
    if (op.type === 'createItem') {
      const categoryIds = ((a.category_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      const modifierGroupIds = ((a.modifier_group_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      await assertMenuRefs(tx, organizationId, { categoryIds, modifierGroupIds });
      const created = await tx.menuItem.create({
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
      if (op.tempId) idMap.set(op.tempId, created.id);
      return;
    }
    if (op.type === 'updateItem') {
      const itemId = this.resolveId(idMap, a.item_id as string);
      const item = await tx.menuItem.findFirst({
        where: { id: itemId, organizationId },
      });
      if (!item) {
        throw new NotFoundException(`Item ${itemId} no longer exists`);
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
    if (op.type === 'createCategory') {
      const restaurantId = a.restaurant_id as string;
      const restaurant = await tx.restaurant.findFirst({ where: { id: restaurantId, organizationId } });
      if (!restaurant) throw new NotFoundException(`Restaurant ${restaurantId} not found`);
      const window = validateAvailabilityWindow(
        a.available_from as string | null | undefined,
        a.available_to as string | null | undefined,
      );
      const created = await tx.menuCategory.create({
        data: {
          restaurantId,
          name: a.name as string,
          description: (a.description as string) ?? null,
          sortOrder: Number(a.sort_order) || 0,
          imageUrl: (a.image_url as string) ?? null,
          isOrderable: a.is_orderable === undefined ? true : (a.is_orderable as boolean),
          availableFrom: window.availableFrom,
          availableTo: window.availableTo,
        },
      });
      if (op.tempId) idMap.set(op.tempId, created.id);
      return;
    }
    if (op.type === 'updateCategory') {
      const categoryId = this.resolveId(idMap, a.category_id as string);
      const category = await tx.menuCategory.findFirst({
        where: { id: categoryId, restaurant: { organizationId } },
      });
      if (!category) throw new NotFoundException(`Category ${categoryId} no longer exists`);
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.description !== undefined) data.description = a.description;
      if (a.sort_order !== undefined) data.sortOrder = Number(a.sort_order);
      if (a.image_url !== undefined) data.imageUrl = a.image_url;
      if (a.is_active !== undefined) data.isActive = a.is_active;
      if (a.is_orderable !== undefined) data.isOrderable = a.is_orderable;
      if (a.available_from !== undefined || a.available_to !== undefined) {
        const window = validateAvailabilityWindow(
          a.available_from as string | null | undefined,
          a.available_to as string | null | undefined,
        );
        data.availableFrom = window.availableFrom;
        data.availableTo = window.availableTo;
      }
      await tx.menuCategory.update({ where: { id: category.id }, data });
      return;
    }
    if (op.type === 'deleteCategory') {
      const categoryId = this.resolveId(idMap, a.category_id as string);
      const category = await tx.menuCategory.findFirst({
        where: { id: categoryId, restaurant: { organizationId } },
      });
      if (!category) throw new NotFoundException(`Category ${categoryId} no longer exists`);
      await tx.menuCategory.delete({ where: { id: category.id } });
      return;
    }
    if (op.type === 'assignItemToCategories') {
      const itemId = this.resolveId(idMap, a.item_id as string);
      const categoryIds = ((a.category_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      const item = await tx.menuItem.findFirst({ where: { id: itemId, organizationId } });
      if (!item) throw new NotFoundException(`Item ${itemId} no longer exists`);
      await assertMenuRefs(tx, organizationId, { categoryIds });
      await tx.menuCategoryItem.deleteMany({ where: { itemId: item.id } });
      for (let i = 0; i < categoryIds.length; i++) {
        await tx.menuCategoryItem.create({ data: { categoryId: categoryIds[i], itemId: item.id, sortOrder: i } });
      }
      return;
    }
    if (op.type === 'createModifierGroup') {
      const modifiers = (a.modifiers as Array<{ name: string; price_in_cents?: number; is_default?: boolean }>) ?? [];
      const itemIds = ((a.item_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      await assertMenuRefs(tx, organizationId, { itemIds });
      const created = await tx.modifierGroup.create({
        data: {
          organizationId,
          name: a.name as string,
          description: (a.description as string) ?? null,
          minSelections: Number(a.min_selections) || 0,
          maxSelections: Number(a.max_selections) || 1,
          modifiers: {
            create: modifiers.map((m, i) => ({
              name: m.name,
              priceInCents: Number(m.price_in_cents) || 0,
              isDefault: m.is_default ?? false,
              sortOrder: i,
            })),
          },
          items: { create: itemIds.map((id, i) => ({ itemId: id, sortOrder: i })) },
        },
      });
      if (op.tempId) idMap.set(op.tempId, created.id);
      return;
    }
    if (op.type === 'updateModifierGroup') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.description !== undefined) data.description = a.description;
      if (a.min_selections !== undefined) data.minSelections = Number(a.min_selections);
      if (a.max_selections !== undefined) data.maxSelections = Number(a.max_selections);
      await tx.modifierGroup.update({ where: { id: group.id }, data });
      return;
    }
    if (op.type === 'deleteModifierGroup') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      await tx.modifierGroup.delete({ where: { id: group.id } });
      return;
    }
    if (op.type === 'addModifier') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const maxSort = await tx.modifier.aggregate({ where: { groupId: group.id }, _max: { sortOrder: true } });
      await tx.modifier.create({
        data: {
          groupId: group.id,
          name: a.name as string,
          priceInCents: Number(a.price_in_cents) || 0,
          isDefault: (a.is_default as boolean) ?? false,
          sortOrder: (maxSort._max.sortOrder ?? -1) + 1,
        },
      });
      return;
    }
    if (op.type === 'updateModifier') {
      const modifierId = this.resolveId(idMap, a.modifier_id as string);
      const modifier = await tx.modifier.findFirst({ where: { id: modifierId, group: { organizationId } } });
      if (!modifier) throw new NotFoundException(`Modifier ${modifierId} no longer exists`);
      const data: Record<string, unknown> = {};
      if (a.name !== undefined) data.name = a.name;
      if (a.price_in_cents !== undefined) data.priceInCents = Number(a.price_in_cents);
      if (a.is_default !== undefined) data.isDefault = a.is_default;
      if (a.is_available !== undefined) data.isAvailable = a.is_available;
      await tx.modifier.update({ where: { id: modifier.id }, data });
      return;
    }
    if (op.type === 'removeModifier') {
      const modifierId = this.resolveId(idMap, a.modifier_id as string);
      const modifier = await tx.modifier.findFirst({ where: { id: modifierId, group: { organizationId } } });
      if (!modifier) throw new NotFoundException(`Modifier ${modifierId} no longer exists`);
      await tx.modifier.delete({ where: { id: modifier.id } });
      return;
    }
    if (op.type === 'attachModifierGroupToItems') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const itemIds = ((a.item_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      await assertMenuRefs(tx, organizationId, { itemIds });
      for (const itemId of itemIds) {
        const exists = await tx.menuItemModifierGroup.findUnique({
          where: { itemId_groupId: { itemId, groupId: group.id } },
        });
        if (!exists) await tx.menuItemModifierGroup.create({ data: { itemId, groupId: group.id, sortOrder: 0 } });
      }
      return;
    }
    if (op.type === 'detachModifierGroupFromItems') {
      const groupId = this.resolveId(idMap, a.group_id as string);
      const group = await tx.modifierGroup.findFirst({ where: { id: groupId, organizationId } });
      if (!group) throw new NotFoundException(`Modifier group ${groupId} no longer exists`);
      const itemIds = ((a.item_ids as string[]) ?? []).map((id) => this.resolveId(idMap, id));
      await tx.menuItemModifierGroup.deleteMany({ where: { groupId: group.id, itemId: { in: itemIds } } });
      return;
    }
    throw new Error(`Unhandled menu change op type: ${op.type}`);
  }
}
