import { validateAvailabilityWindow } from '../../menu/menu-availability';
import { assertMenuRefs } from '../../menu/menu-refs';
import { type McpToolKit, json, ok, err } from './tool-kit';

export function registerMenuTools(kit: McpToolKit): void {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  MENU CATEGORIES — Read & Write
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListMenuCategories',
    'List all menu categories for a restaurant, including item counts.',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID' },
      },
      required: ['restaurant_id'],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      const categories = await kit.prisma.menuCategory.findMany({
        where: { restaurantId: args.restaurant_id as string },
        include: { _count: { select: { items: true } } },
        orderBy: { sortOrder: 'asc' },
      });
      return json(categories);
    },
  );

  kit.register(
    'CreateMenuCategory',
    'Create a new menu category for a restaurant (e.g., Appetizers, Entrees, Drinks). Optionally set a time-of-day availability window so the category only appears on the customer storefront during certain hours (late-night, breakfast, etc.).',
    {
      type: 'object' as const,
      properties: {
        restaurant_id: { type: 'string', description: 'Restaurant ID' },
        name: { type: 'string', description: 'Category name (e.g., "Appetizers")' },
        description: { type: 'string', description: 'Optional description' },
        sort_order: { type: 'number', description: 'Display order (lower = first). Default 0.' },
        image_url: { type: 'string', description: 'Optional category image URL' },
        is_orderable: {
          type: 'boolean',
          description:
            'When false, the category is visible on the menu showcase but hidden from the cart. Use for alcohol or in-store-only categories. Defaults to true.',
        },
        available_from: {
          type: 'string',
          description:
            '"HH:MM" 24h in the restaurant\'s local timezone. Omit (or pass with available_to omitted) for "always available". Required if available_to is set.',
        },
        available_to: {
          type: 'string',
          description:
            '"HH:MM" 24h. If less than available_from, the window crosses midnight (e.g. 23:00–03:00 = late-night). Required if available_from is set.',
        },
      },
      required: ['restaurant_id', 'name'],
    },
    async (args, ctx) => {
      await kit.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
      let window: { availableFrom: string | null; availableTo: string | null };
      try {
        window = validateAvailabilityWindow(
          args.available_from as string | null | undefined,
          args.available_to as string | null | undefined,
        );
      } catch (err) {
        return err((err as Error).message);
      }
      const category = await kit.prisma.menuCategory.create({
        data: {
          restaurantId: args.restaurant_id as string,
          name: args.name as string,
          description: (args.description as string) ?? null,
          sortOrder: Number(args.sort_order) || 0,
          imageUrl: (args.image_url as string) ?? null,
          isOrderable: args.is_orderable === undefined ? true : (args.is_orderable as boolean),
          availableFrom: window.availableFrom,
          availableTo: window.availableTo,
        },
      });
      return ok(`Category "${category.name}" created (id: ${category.id})`);
    },
  );

  kit.register(
    'UpdateMenuCategory',
    'Update an existing menu category. Pass available_from and available_to as a pair to set a time-of-day window; pass both as null to clear it (category becomes always-available). Pass is_orderable: false for view-only categories (e.g. alcohol, items that need staff guidance) — they appear on the brand-facing menu but cannot be added to the online order.',
    {
      type: 'object' as const,
      properties: {
        category_id: { type: 'string', description: 'Category ID to update' },
        name: { type: 'string', description: 'New name' },
        description: { type: 'string', description: 'New description' },
        sort_order: { type: 'number', description: 'New display order' },
        image_url: { type: 'string', description: 'New image URL' },
        is_active: { type: 'boolean', description: 'Show/hide category everywhere (true by default)' },
        is_orderable: {
          type: 'boolean',
          description:
            'When false, the category is visible on the menu showcase but hidden from the cart. Use for alcohol, in-store-only items, or anything that needs staff guidance to order. Defaults to true.',
        },
        available_from: {
          type: 'string',
          description:
            '"HH:MM" 24h in the restaurant\'s local timezone. Pass null to clear. Must be paired with available_to.',
        },
        available_to: {
          type: 'string',
          description: '"HH:MM" 24h. If less than available_from, the window crosses midnight. Pass null to clear.',
        },
      },
      required: ['category_id'],
    },
    async (args, ctx) => {
      const category = await kit.prisma.menuCategory.findFirst({
        where: { id: args.category_id as string, restaurant: { organizationId: ctx.organization.id } },
      });
      if (!category) return err('Category not found');
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = args.name;
      if (args.description !== undefined) data.description = args.description;
      if (args.sort_order !== undefined) data.sortOrder = Number(args.sort_order);
      if (args.image_url !== undefined) data.imageUrl = args.image_url;
      if (args.is_active !== undefined) data.isActive = args.is_active;
      if (args.is_orderable !== undefined) data.isOrderable = args.is_orderable;
      if (args.available_from !== undefined || args.available_to !== undefined) {
        try {
          const window = validateAvailabilityWindow(
            args.available_from as string | null | undefined,
            args.available_to as string | null | undefined,
          );
          data.availableFrom = window.availableFrom;
          data.availableTo = window.availableTo;
        } catch (err) {
          return err((err as Error).message);
        }
      }
      const updated = await kit.prisma.menuCategory.update({ where: { id: category.id }, data });
      return ok(`Category "${updated.name}" updated`);
    },
  );

  kit.register(
    'DeleteMenuCategory',
    'Delete a menu category. Items in this category are NOT deleted — just unlinked.',
    {
      type: 'object' as const,
      properties: {
        category_id: { type: 'string', description: 'Category ID to delete' },
      },
      required: ['category_id'],
    },
    async (args, ctx) => {
      const category = await kit.prisma.menuCategory.findFirst({
        where: { id: args.category_id as string, restaurant: { organizationId: ctx.organization.id } },
      });
      if (!category) return err('Category not found');
      await kit.prisma.menuCategory.delete({ where: { id: category.id } });
      return ok(`Category "${category.name}" deleted`);
    },
  );

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  MENU ITEMS — Read & Write
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListMenuItems',
    "List menu items for the organization. Filter by category_id, status, or name_contains. To find a specific item, pass name_contains. The result includes a `truncated` flag — if it is true the list is incomplete, so narrow it (name_contains / category_id) or raise the limit before telling the operator an item does not exist. Rows are a summary (no descriptions/images/modifier details) — call GetMenuItem(item_id) for an item's full detail.",
    {
      type: 'object' as const,
      properties: {
        category_id: { type: 'string', description: 'Filter by category ID (optional)' },
        status: {
          type: 'string',
          enum: ['ACTIVE', 'ARCHIVED', 'OUT_OF_STOCK'],
          description: 'Filter by status (optional)',
        },
        name_contains: {
          type: 'string',
          description:
            'Case-insensitive substring match on the item name. Use this to look up a specific item by name (e.g. "Banh Mi Pizza").',
        },
        limit: { type: 'number', description: 'Max items to return (default 200)' },
      },
    },
    async (args, ctx) => {
      const where: Record<string, unknown> = { organizationId: ctx.organization.id };
      if (args.status) where.status = args.status;
      if (args.category_id) {
        where.categories = { some: { categoryId: args.category_id } };
      }
      if (args.name_contains) {
        where.name = { contains: args.name_contains as string, mode: 'insensitive' };
      }
      const take = Number(args.limit) || 200;
      const rows = await kit.prisma.menuItem.findMany({
        where,
        select: {
          id: true,
          name: true,
          priceInCents: true,
          status: true,
          tags: true,
          categories: { select: { category: { select: { id: true, name: true } } } },
          modifierGroups: { select: { group: { select: { id: true, name: true } } } },
        },
        orderBy: { name: 'asc' },
        take: take + 1,
      });
      const truncated = rows.length > take;
      const items = (truncated ? rows.slice(0, take) : rows).map((r) => ({
        id: r.id,
        name: r.name,
        priceInCents: r.priceInCents,
        status: r.status,
        tags: r.tags,
        categories: (r.categories ?? []).map((c) => c.category),
        modifierGroups: (r.modifierGroups ?? []).map((m) => m.group),
      }));
      return json({ items, count: items.length, truncated });
    },
  );

  kit.register(
    'GetMenuItem',
    "Get one menu item with full detail: description, image, tags, the categories it belongs to, and all its modifier groups + modifiers. Use after ListMenuItems when you need an item's modifiers or full fields.",
    {
      type: 'object' as const,
      properties: { item_id: { type: 'string', description: 'Menu item ID' } },
      required: ['item_id'],
    },
    async (args, ctx) => {
      const item = await kit.prisma.menuItem.findFirst({
        where: { id: args.item_id as string, organizationId: ctx.organization.id },
        include: {
          categories: { include: { category: { select: { id: true, name: true } } } },
          modifierGroups: { include: { group: { include: { modifiers: { orderBy: { sortOrder: 'asc' } } } } } },
        },
      });
      if (!item) return err('Item not found');
      return json(item);
    },
  );

  kit.register(
    'CreateMenuItem',
    'Create a new menu item (food/drink). Optionally assign to categories and modifier groups in the same call.',
    {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Item name (e.g., "Margherita Pizza")' },
        description: { type: 'string', description: 'Item description' },
        price_in_cents: { type: 'number', description: 'Price in cents (1299 = $12.99)' },
        image_url: { type: 'string', description: 'Product image URL' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags like "vegetarian", "gluten-free", "spicy"',
        },
        calories: { type: 'number', description: 'Calorie count' },
        prep_time_min: { type: 'number', description: 'Estimated prep time in minutes' },
        tax_rate_percent: { type: 'number', description: 'Tax rate (5.0 = 5% GST). Default 0.' },
        category_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Category IDs to assign this item to',
        },
        modifier_group_ids: { type: 'array', items: { type: 'string' }, description: 'Modifier group IDs to attach' },
      },
      required: ['name', 'price_in_cents'],
    },
    async (args, ctx) => {
      const categoryIds = (args.category_ids as string[]) ?? [];
      const modifierGroupIds = (args.modifier_group_ids as string[]) ?? [];
      await assertMenuRefs(kit.prisma, ctx.organization.id, { categoryIds, modifierGroupIds });
      const item = await kit.prisma.menuItem.create({
        data: {
          organizationId: ctx.organization.id,
          name: args.name as string,
          description: (args.description as string) ?? null,
          priceInCents: Number(args.price_in_cents),
          imageUrl: (args.image_url as string) ?? null,
          tags: (args.tags as string[]) ?? [],
          calories: args.calories != null ? Number(args.calories) : null,
          prepTimeMin: args.prep_time_min != null ? Number(args.prep_time_min) : null,
          taxRatePercent: Number(args.tax_rate_percent) || 0,
          categories: {
            create: categoryIds.map((cid, i) => ({ categoryId: cid, sortOrder: i })),
          },
          modifierGroups: {
            create: modifierGroupIds.map((gid, i) => ({ groupId: gid, sortOrder: i })),
          },
        },
      });
      return ok(`Item "${item.name}" created (id: ${item.id}, $${(item.priceInCents / 100).toFixed(2)})`);
    },
  );

  kit.register(
    'UpdateMenuItem',
    'Update an existing menu item.',
    {
      type: 'object' as const,
      properties: {
        item_id: { type: 'string', description: 'Menu item ID' },
        name: { type: 'string' },
        description: { type: 'string' },
        price_in_cents: { type: 'number' },
        image_url: { type: 'string' },
        status: { type: 'string', enum: ['ACTIVE', 'ARCHIVED', 'OUT_OF_STOCK'] },
        tags: { type: 'array', items: { type: 'string' } },
        calories: { type: 'number' },
        prep_time_min: { type: 'number' },
        tax_rate_percent: { type: 'number' },
      },
      required: ['item_id'],
    },
    async (args, ctx) => {
      const item = await kit.prisma.menuItem.findFirst({
        where: { id: args.item_id as string, organizationId: ctx.organization.id },
      });
      if (!item) return err('Item not found');
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = args.name;
      if (args.description !== undefined) data.description = args.description;
      if (args.price_in_cents !== undefined) data.priceInCents = Number(args.price_in_cents);
      if (args.image_url !== undefined) data.imageUrl = args.image_url;
      if (args.status !== undefined) {
        data.status = args.status;
        if (args.status === 'ARCHIVED') data.archivedAt = new Date();
        if (args.status === 'ACTIVE') data.archivedAt = null;
      }
      if (args.tags !== undefined) data.tags = args.tags;
      if (args.calories !== undefined) data.calories = Number(args.calories);
      if (args.prep_time_min !== undefined) data.prepTimeMin = Number(args.prep_time_min);
      if (args.tax_rate_percent !== undefined) data.taxRatePercent = Number(args.tax_rate_percent);
      const updated = await kit.prisma.menuItem.update({ where: { id: item.id }, data });
      return ok(`Item "${updated.name}" updated`);
    },
  );

  kit.register(
    'AssignItemToCategories',
    'Set which categories a menu item belongs to. Replaces existing assignments.',
    {
      type: 'object' as const,
      properties: {
        item_id: { type: 'string', description: 'Menu item ID' },
        category_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Category IDs to assign (replaces current)',
        },
      },
      required: ['item_id', 'category_ids'],
    },
    async (args, ctx) => {
      const item = await kit.prisma.menuItem.findFirst({
        where: { id: args.item_id as string, organizationId: ctx.organization.id },
      });
      if (!item) return err('Item not found');
      const categoryIds = args.category_ids as string[];
      await assertMenuRefs(kit.prisma, ctx.organization.id, { categoryIds });
      await kit.prisma.$transaction([
        kit.prisma.menuCategoryItem.deleteMany({ where: { itemId: item.id } }),
        ...categoryIds.map((cid, i) =>
          kit.prisma.menuCategoryItem.create({
            data: { categoryId: cid, itemId: item.id, sortOrder: i },
          }),
        ),
      ]);
      return ok(`Item "${item.name}" assigned to ${categoryIds.length} categories`);
    },
  );

  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  //  MODIFIER GROUPS & MODIFIERS — Read & Write
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  kit.register(
    'ListModifierGroups',
    'List modifier groups (summary: name, selection rules, modifier count). Call GetModifierGroup(modifier_group_id) for the full modifier list.',
    {
      type: 'object' as const,
      properties: {
        limit: { type: 'number', description: 'Max groups to return (default 200)' },
      },
    },
    async (args, ctx) => {
      const take = Number(args.limit) || 200;
      const rows = await kit.prisma.modifierGroup.findMany({
        where: { organizationId: ctx.organization.id },
        select: {
          id: true,
          name: true,
          description: true,
          minSelections: true,
          maxSelections: true,
          _count: { select: { modifiers: true } },
        },
        orderBy: { name: 'asc' },
        take: take + 1,
      });
      const truncated = rows.length > take;
      const groups = (truncated ? rows.slice(0, take) : rows).map((g) => ({
        id: g.id,
        name: g.name,
        description: g.description,
        minSelections: g.minSelections,
        maxSelections: g.maxSelections,
        modifierCount: g._count.modifiers,
      }));
      return json({ groups, count: groups.length, truncated });
    },
  );

  kit.register(
    'GetModifierGroup',
    'Get one modifier group with all its modifiers (name, price, default/availability).',
    {
      type: 'object' as const,
      properties: { modifier_group_id: { type: 'string', description: 'Modifier group ID' } },
      required: ['modifier_group_id'],
    },
    async (args, ctx) => {
      const group = await kit.prisma.modifierGroup.findFirst({
        where: { id: args.modifier_group_id as string, organizationId: ctx.organization.id },
        include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
      });
      if (!group) return err('Modifier group not found');
      return json(group);
    },
  );

  kit.register(
    'CreateModifierGroup',
    'Create a modifier group (e.g., "Size", "Toppings") with its modifiers in one call.',
    {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Group name (e.g., "Pizza Size")' },
        description: { type: 'string', description: 'Optional description' },
        min_selections: { type: 'number', description: '0 = optional, 1 = must pick at least one. Default 0.' },
        max_selections: { type: 'number', description: '1 = radio/single choice, >1 = multi-select. Default 1.' },
        modifiers: {
          type: 'array',
          description: 'Modifiers to create with this group',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Modifier name (e.g., "Large")' },
              price_in_cents: { type: 'number', description: 'Additional cost in cents. 0 = no upcharge.' },
              is_default: { type: 'boolean', description: 'Pre-selected by default?' },
            },
            required: ['name'],
          },
        },
        item_ids: { type: 'array', items: { type: 'string' }, description: 'Menu item IDs to attach this group to' },
      },
      required: ['name'],
    },
    async (args, ctx) => {
      const modifiers =
        (args.modifiers as Array<{ name: string; price_in_cents?: number; is_default?: boolean }>) ?? [];
      const itemIds = (args.item_ids as string[]) ?? [];
      await assertMenuRefs(kit.prisma, ctx.organization.id, { itemIds });
      const group = await kit.prisma.modifierGroup.create({
        data: {
          organizationId: ctx.organization.id,
          name: args.name as string,
          description: (args.description as string) ?? null,
          minSelections: Number(args.min_selections) || 0,
          maxSelections: Number(args.max_selections) || 1,
          modifiers: {
            create: modifiers.map((m, i) => ({
              name: m.name,
              priceInCents: Number(m.price_in_cents) || 0,
              isDefault: m.is_default ?? false,
              sortOrder: i,
            })),
          },
          items: {
            create: itemIds.map((id, i) => ({ itemId: id, sortOrder: i })),
          },
        },
        include: { modifiers: true },
      });
      return ok(
        `Modifier group "${group.name}" created (id: ${group.id}) with ${group.modifiers.length} modifiers, attached to ${itemIds.length} items`,
      );
    },
  );

  kit.register(
    'UpdateModifierGroup',
    'Update a modifier group (name, selection rules). Use AddModifier/UpdateModifier for individual modifiers.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID' },
        name: { type: 'string' },
        description: { type: 'string' },
        min_selections: { type: 'number' },
        max_selections: { type: 'number' },
      },
      required: ['group_id'],
    },
    async (args, ctx) => {
      const group = await kit.prisma.modifierGroup.findFirst({
        where: { id: args.group_id as string, organizationId: ctx.organization.id },
      });
      if (!group) return err('Modifier group not found');
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = args.name;
      if (args.description !== undefined) data.description = args.description;
      if (args.min_selections !== undefined) data.minSelections = Number(args.min_selections);
      if (args.max_selections !== undefined) data.maxSelections = Number(args.max_selections);
      const updated = await kit.prisma.modifierGroup.update({ where: { id: group.id }, data });
      return ok(`Modifier group "${updated.name}" updated`);
    },
  );

  kit.register(
    'AddModifier',
    'Add a modifier option to an existing group (e.g., add "Extra Large" to the "Size" group).',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID' },
        name: { type: 'string', description: 'Modifier name (e.g., "Extra Cheese")' },
        price_in_cents: { type: 'number', description: 'Additional cost in cents. Default 0.' },
        is_default: { type: 'boolean', description: 'Pre-selected? Default false.' },
      },
      required: ['group_id', 'name'],
    },
    async (args, ctx) => {
      const group = await kit.prisma.modifierGroup.findFirst({
        where: { id: args.group_id as string, organizationId: ctx.organization.id },
      });
      if (!group) return err('Modifier group not found');
      const maxSort = await kit.prisma.modifier.aggregate({
        where: { groupId: group.id },
        _max: { sortOrder: true },
      });
      const modifier = await kit.prisma.modifier.create({
        data: {
          groupId: group.id,
          name: args.name as string,
          priceInCents: Number(args.price_in_cents) || 0,
          isDefault: (args.is_default as boolean) ?? false,
          sortOrder: (maxSort._max.sortOrder ?? -1) + 1,
        },
      });
      return ok(`Modifier "${modifier.name}" added to "${group.name}" (id: ${modifier.id})`);
    },
  );

  kit.register(
    'UpdateModifier',
    'Update a modifier option (name, price, availability).',
    {
      type: 'object' as const,
      properties: {
        modifier_id: { type: 'string', description: 'Modifier ID' },
        name: { type: 'string' },
        price_in_cents: { type: 'number' },
        is_default: { type: 'boolean' },
        is_available: { type: 'boolean', description: 'Set to false to mark temporarily unavailable' },
      },
      required: ['modifier_id'],
    },
    async (args, ctx) => {
      const modifier = await kit.prisma.modifier.findFirst({
        where: { id: args.modifier_id as string, group: { organizationId: ctx.organization.id } },
      });
      if (!modifier) return err('Modifier not found');
      const data: Record<string, unknown> = {};
      if (args.name !== undefined) data.name = args.name;
      if (args.price_in_cents !== undefined) data.priceInCents = Number(args.price_in_cents);
      if (args.is_default !== undefined) data.isDefault = args.is_default;
      if (args.is_available !== undefined) data.isAvailable = args.is_available;
      const updated = await kit.prisma.modifier.update({ where: { id: modifier.id }, data });
      return ok(`Modifier "${updated.name}" updated`);
    },
  );

  kit.register(
    'AttachModifierGroupToItems',
    'Attach a modifier group to one or more menu items.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID' },
        item_ids: { type: 'array', items: { type: 'string' }, description: 'Menu item IDs to attach to' },
      },
      required: ['group_id', 'item_ids'],
    },
    async (args, ctx) => {
      const group = await kit.prisma.modifierGroup.findFirst({
        where: { id: args.group_id as string, organizationId: ctx.organization.id },
      });
      if (!group) return err('Modifier group not found');
      const itemIds = args.item_ids as string[];
      await assertMenuRefs(kit.prisma, ctx.organization.id, { itemIds });
      let attached = 0;
      for (const itemId of itemIds) {
        const exists = await kit.prisma.menuItemModifierGroup.findUnique({
          where: { itemId_groupId: { itemId, groupId: group.id } },
        });
        if (!exists) {
          await kit.prisma.menuItemModifierGroup.create({
            data: { itemId, groupId: group.id, sortOrder: 0 },
          });
          attached++;
        }
      }
      return ok(
        `Modifier group "${group.name}" attached to ${attached} new items (${itemIds.length - attached} already had it)`,
      );
    },
  );

  kit.register(
    'DetachModifierGroupFromItems',
    'Remove a modifier group from specific menu items. The group itself and its other attachments are kept. Use this when an option should stop appearing on some items but stay on others.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID' },
        item_ids: { type: 'array', items: { type: 'string' }, description: 'Menu item IDs to detach from' },
      },
      required: ['group_id', 'item_ids'],
    },
    async (args, ctx) => {
      const group = await kit.prisma.modifierGroup.findFirst({
        where: { id: args.group_id as string, organizationId: ctx.organization.id },
      });
      if (!group) return err('Modifier group not found');
      const itemIds = args.item_ids as string[];
      const { count } = await kit.prisma.menuItemModifierGroup.deleteMany({
        where: { groupId: group.id, itemId: { in: itemIds } },
      });
      return ok(`Modifier group "${group.name}" detached from ${count} items`);
    },
  );

  kit.register(
    'DeleteModifierGroup',
    'Delete a modifier group entirely, including its modifiers. It is removed from every item it was attached to. Past orders are unaffected. To remove it from only some items, use DetachModifierGroupFromItems instead.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID to delete' },
      },
      required: ['group_id'],
    },
    async (args, ctx) => {
      const group = await kit.prisma.modifierGroup.findFirst({
        where: { id: args.group_id as string, organizationId: ctx.organization.id },
        include: { _count: { select: { items: true, modifiers: true } } },
      });
      if (!group) return err('Modifier group not found');
      await kit.prisma.modifierGroup.delete({ where: { id: group.id } });
      return ok(
        `Modifier group "${group.name}" deleted (${group._count.modifiers} modifiers, was attached to ${group._count.items} items)`,
      );
    },
  );

  kit.register(
    'RemoveModifier',
    'Delete a single modifier option from a group (e.g., remove "Large" from the "Size" group). Past orders are unaffected.',
    {
      type: 'object' as const,
      properties: {
        modifier_id: { type: 'string', description: 'Modifier ID to delete' },
      },
      required: ['modifier_id'],
    },
    async (args, ctx) => {
      const modifier = await kit.prisma.modifier.findFirst({
        where: { id: args.modifier_id as string, group: { organizationId: ctx.organization.id } },
        include: { group: { select: { name: true } } },
      });
      if (!modifier) return err('Modifier not found');
      await kit.prisma.modifier.delete({ where: { id: modifier.id } });
      return ok(`Modifier "${modifier.name}" removed from "${modifier.group.name}"`);
    },
  );
}
