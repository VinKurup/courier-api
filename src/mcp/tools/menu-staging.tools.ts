import { validateAvailabilityWindow } from '../../menu/menu-availability';
import { type McpToolKit, json, err } from './tool-kit';

export function registerMenuStagingTools(kit: McpToolKit): void {
  kit.register(
    'StageCreateMenuItem',
    'Stage a NEW menu item as a pending change. It is NOT saved until the operator clicks Confirm. Returns the running change-set. category_ids/modifier_group_ids must reference existing IDs. Returns a tempId you can pass to later staged tools (e.g. category_ids on StageCreateMenuItem, or StageAssignItemToCategories).',
    {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Item name (e.g., "Margherita Pizza")' },
        description: { type: 'string', description: 'Item description' },
        price_in_cents: { type: 'number', description: 'Price in cents (1299 = $12.99)' },
        image_url: { type: 'string', description: 'Product image URL' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags like "vegetarian", "spicy"' },
        calories: { type: 'number', description: 'Calorie count' },
        prep_time_min: { type: 'number', description: 'Estimated prep time in minutes' },
        tax_rate_percent: { type: 'number', description: 'Tax rate (5.0 = 5% GST). Default 0.' },
        category_ids: { type: 'array', items: { type: 'string' }, description: 'Existing category IDs to assign' },
        modifier_group_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Existing modifier group IDs to attach',
        },
      },
      required: ['name', 'price_in_cents'],
    },
    async (args, ctx) => {
      const priceInCents = Number(args.price_in_cents);
      const summary = `Add "${args.name as string}" ($${(priceInCents / 100).toFixed(2)})`;
      const tempId = kit.menuChangeSetService.newTempId();
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'createItem',
        args,
        summary,
        tempId,
      });
      return json({ tempId, set });
    },
  );

  kit.register(
    'StageUpdateMenuItem',
    'Stage an UPDATE to an existing menu item as a pending change. It is NOT saved until the operator clicks Confirm. Returns the running change-set.',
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
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'updateItem',
        args,
        summary: `Update "${item.name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageCreateMenuCategory',
    'Stage a NEW menu category as a pending change (not saved until Confirm). Returns a tempId you can pass as a category_id to staged item tools.',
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
      const restaurant = await kit.prisma.restaurant.findFirst({
        where: { id: args.restaurant_id as string, organizationId: ctx.organization.id },
      });
      if (!restaurant) return err('Restaurant not found');
      try {
        validateAvailabilityWindow(
          args.available_from as string | null | undefined,
          args.available_to as string | null | undefined,
        );
      } catch (err) {
        return err((err as Error).message);
      }
      const tempId = kit.menuChangeSetService.newTempId();
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'createCategory',
        args,
        summary: `Add category "${args.name as string}"`,
        tempId,
      });
      return json({ tempId, set });
    },
  );

  kit.register(
    'StageUpdateMenuCategory',
    'Stage an UPDATE to a category (not saved until Confirm). category_id may be a real id or a tempId from StageCreateMenuCategory.',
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
      const categoryId = args.category_id as string;
      let name = categoryId;
      if (!categoryId.startsWith('tmp_')) {
        const category = await kit.prisma.menuCategory.findFirst({
          where: { id: categoryId, restaurant: { organizationId: ctx.organization.id } },
        });
        if (!category) return err('Category not found');
        name = category.name;
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'updateCategory',
        args,
        summary: `Update category "${name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageDeleteMenuCategory',
    'Stage a DELETE of a category (not saved until Confirm). category_id may be a real id or a tempId from StageCreateMenuCategory.',
    {
      type: 'object' as const,
      properties: {
        category_id: { type: 'string', description: 'Category ID to delete' },
      },
      required: ['category_id'],
    },
    async (args, ctx) => {
      const categoryId = args.category_id as string;
      let name = categoryId;
      if (!categoryId.startsWith('tmp_')) {
        const category = await kit.prisma.menuCategory.findFirst({
          where: { id: categoryId, restaurant: { organizationId: ctx.organization.id } },
        });
        if (!category) return err('Category not found');
        name = category.name;
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'deleteCategory',
        args,
        summary: `Delete category "${name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageAssignItemToCategories',
    'Stage an item↔category assignment as a pending change (not saved until Confirm). Replaces existing assignments. category_ids and item_id may be real ids or tempIds from staged create tools.',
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
      const itemId = args.item_id as string;
      const categoryIds = (args.category_ids as string[]) ?? [];
      const active = await kit.menuChangeSetService.getActive(ctx.organization.id);
      const badCats = kit.menuChangeSetService.unresolvedTempRefs(active, categoryIds, 'createCategory');
      if (badCats.length)
        return err(`Unknown staged category ref(s): ${badCats.join(', ')}. Stage the category first.`);
      let name = itemId;
      if (!itemId.startsWith('tmp_')) {
        const item = await kit.prisma.menuItem.findFirst({
          where: { id: itemId, organizationId: ctx.organization.id },
        });
        if (!item) return err('Item not found');
        name = item.name;
      } else if (kit.menuChangeSetService.unresolvedTempRefs(active, [itemId], 'createItem').length) {
        return err(`Unknown staged item ref: ${itemId}. Stage the item first.`);
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'assignItemToCategories',
        args,
        summary: `Assign "${name}" to ${categoryIds.length} categor${categoryIds.length === 1 ? 'y' : 'ies'}`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageCreateModifierGroup',
    'Stage a NEW modifier group (e.g., "Size", "Toppings") with its modifiers as a pending change (not saved until Confirm). Returns a tempId you can pass to StageAttachModifierGroupToItems or as a modifier_group_id.',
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
      const active = await kit.menuChangeSetService.getActive(ctx.organization.id);
      const itemIds = (args.item_ids as string[]) ?? [];
      const badItems = kit.menuChangeSetService.unresolvedTempRefs(active, itemIds, 'createItem');
      if (badItems.length) return err(`Unknown staged item ref(s): ${badItems.join(', ')}. Stage the item first.`);
      const tempId = kit.menuChangeSetService.newTempId();
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'createModifierGroup',
        args,
        summary: `Add modifier group "${args.name as string}"`,
        tempId,
      });
      return json({ tempId, set });
    },
  );

  kit.register(
    'StageUpdateModifierGroup',
    'Stage an UPDATE to a modifier group (not saved until Confirm). group_id may be a real id or a tempId from StageCreateModifierGroup.',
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
      const groupId = args.group_id as string;
      let name = groupId;
      if (!groupId.startsWith('tmp_')) {
        const group = await kit.prisma.modifierGroup.findFirst({
          where: { id: groupId, organizationId: ctx.organization.id },
        });
        if (!group) return err('Modifier group not found');
        name = group.name;
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'updateModifierGroup',
        args,
        summary: `Update modifier group "${name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageDeleteModifierGroup',
    'Stage a DELETE of a modifier group (not saved until Confirm). group_id may be a real id or a tempId from StageCreateModifierGroup.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID to delete' },
      },
      required: ['group_id'],
    },
    async (args, ctx) => {
      const groupId = args.group_id as string;
      let name = groupId;
      if (!groupId.startsWith('tmp_')) {
        const group = await kit.prisma.modifierGroup.findFirst({
          where: { id: groupId, organizationId: ctx.organization.id },
        });
        if (!group) return err('Modifier group not found');
        name = group.name;
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'deleteModifierGroup',
        args,
        summary: `Delete modifier group "${name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageAddModifier',
    'Stage adding a modifier option to an existing or staged group (not saved until Confirm).',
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
      const groupId = args.group_id as string;
      if (groupId.startsWith('tmp_')) {
        const active = await kit.menuChangeSetService.getActive(ctx.organization.id);
        const bad = kit.menuChangeSetService.unresolvedTempRefs(active, [groupId], 'createModifierGroup');
        if (bad.length) return err(`Unknown staged modifier group ref: ${bad.join(', ')}. Stage the group first.`);
      } else {
        const group = await kit.prisma.modifierGroup.findFirst({
          where: { id: groupId, organizationId: ctx.organization.id },
        });
        if (!group) return err('Modifier group not found');
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'addModifier',
        args,
        summary: `Add modifier "${args.name as string}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageUpdateModifier',
    'Stage an UPDATE to a modifier option (not saved until Confirm). modifier_id must be a real id (modifiers do not get temp ids).',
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
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'updateModifier',
        args,
        summary: `Update modifier "${modifier.name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageRemoveModifier',
    'Stage a DELETE of a modifier option (not saved until Confirm). modifier_id must be a real id.',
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
      });
      if (!modifier) return err('Modifier not found');
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'removeModifier',
        args,
        summary: `Remove modifier "${modifier.name}"`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageAttachModifierGroupToItems',
    'Stage attaching a modifier group to one or more menu items (not saved until Confirm). group_id and item_ids may be real ids or tempIds from staged create tools.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID' },
        item_ids: { type: 'array', items: { type: 'string' }, description: 'Menu item IDs to attach to' },
      },
      required: ['group_id', 'item_ids'],
    },
    async (args, ctx) => {
      const groupId = args.group_id as string;
      const itemIds = (args.item_ids as string[]) ?? [];
      const active = await kit.menuChangeSetService.getActive(ctx.organization.id);
      if (groupId.startsWith('tmp_')) {
        const bad = kit.menuChangeSetService.unresolvedTempRefs(active, [groupId], 'createModifierGroup');
        if (bad.length) return err(`Unknown staged modifier group ref: ${bad.join(', ')}. Stage the group first.`);
      }
      const badItems = kit.menuChangeSetService.unresolvedTempRefs(
        active,
        itemIds.filter((id) => id.startsWith('tmp_')),
        'createItem',
      );
      if (badItems.length) return err(`Unknown staged item ref(s): ${badItems.join(', ')}. Stage the item first.`);
      let groupName = groupId;
      if (!groupId.startsWith('tmp_')) {
        const group = await kit.prisma.modifierGroup.findFirst({
          where: { id: groupId, organizationId: ctx.organization.id },
        });
        if (!group) return err('Modifier group not found');
        groupName = group.name;
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'attachModifierGroupToItems',
        args,
        summary: `Attach "${groupName}" <-> ${itemIds.length} item${itemIds.length === 1 ? '' : 's'}`,
      });
      return json(set);
    },
  );

  kit.register(
    'StageDetachModifierGroupFromItems',
    'Stage removing a modifier group from specific menu items (not saved until Confirm). The group itself and its other attachments are kept.',
    {
      type: 'object' as const,
      properties: {
        group_id: { type: 'string', description: 'Modifier group ID' },
        item_ids: { type: 'array', items: { type: 'string' }, description: 'Menu item IDs to detach from' },
      },
      required: ['group_id', 'item_ids'],
    },
    async (args, ctx) => {
      const groupId = args.group_id as string;
      const itemIds = (args.item_ids as string[]) ?? [];
      const active = await kit.menuChangeSetService.getActive(ctx.organization.id);
      if (groupId.startsWith('tmp_')) {
        const bad = kit.menuChangeSetService.unresolvedTempRefs(active, [groupId], 'createModifierGroup');
        if (bad.length) return err(`Unknown staged modifier group ref: ${bad.join(', ')}. Stage the group first.`);
      }
      const badItems = kit.menuChangeSetService.unresolvedTempRefs(
        active,
        itemIds.filter((id) => id.startsWith('tmp_')),
        'createItem',
      );
      if (badItems.length) return err(`Unknown staged item ref(s): ${badItems.join(', ')}. Stage the item first.`);
      let groupName = groupId;
      if (!groupId.startsWith('tmp_')) {
        const group = await kit.prisma.modifierGroup.findFirst({
          where: { id: groupId, organizationId: ctx.organization.id },
        });
        if (!group) return err('Modifier group not found');
        groupName = group.name;
      }
      const set = await kit.menuChangeSetService.appendOp(ctx.organization.id, {
        type: 'detachModifierGroupFromItems',
        args,
        summary: `Detach "${groupName}" <-> ${itemIds.length} item${itemIds.length === 1 ? '' : 's'}`,
      });
      return json(set);
    },
  );
}
