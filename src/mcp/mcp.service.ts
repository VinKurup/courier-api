import { Injectable, Logger, OnModuleInit, HttpException } from '@nestjs/common';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type Tool,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Organization } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { FeedbackService } from '../feedback/feedback.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { UploadsService } from '../uploads/uploads.service';
import { IngestionService } from '../storefronts/ingestion/ingestion.service';
import { CustomDomainService } from '../storefronts/custom-domain.service';
import { CouponsService } from '../coupons/coupons.service';
import { MenuIngestionService } from '../menu-ingestion/menu-ingestion.service';

export interface McpRequestContext {
  organization: Organization;
  userId?: string;
  sessionId?: string;
  lastUserMessage?: string;
}

type ToolHandler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

@Injectable()
export class McpService implements OnModuleInit {
  private readonly logger = new Logger(McpService.name);
  private toolDefs: Tool[] = [];
  private toolHandlers = new Map<string, ToolHandler>();

  constructor(
    private readonly feedbackService: FeedbackService,
    private readonly prisma: PrismaService,
    private readonly dispatchService: DispatchService,
    private readonly uploadsService: UploadsService,
    private readonly ingestionService: IngestionService,
    private readonly customDomainService: CustomDomainService,
    private readonly couponsService: CouponsService,
    private readonly menuIngestionService: MenuIngestionService,
  ) {}

  onModuleInit(): void {
    this.registerTools();
    this.logger.log(`Registered ${this.toolDefs.length} MCP tools`);
  }

  async handleRequest(req: IncomingMessage, res: ServerResponse, body: unknown, ctx: McpRequestContext): Promise<void> {
    const server = this.createServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    try {
      await transport.handleRequest(req, res, body);
    } finally {
      await transport.close();
      await server.close();
    }
  }

  createServer(ctx: McpRequestContext): Server {
    const server = new Server(
      { name: 'runyourtable', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.toolDefs,
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const handler = this.toolHandlers.get(name);
      if (!handler) {
        return { content: [{ type: 'text' as const, text: `Unknown tool: ${name}` }], isError: true };
      }
      try {
        return await handler(request.params.arguments ?? {}, ctx);
      } catch (e) {
        let message: string;
        if (e instanceof HttpException) {
          const res = e.getResponse();
          message = typeof res === 'string' ? res : JSON.stringify(res, null, 2);
        } else {
          message = e instanceof Error ? e.message : 'Unknown error';
        }
        return { content: [{ type: 'text' as const, text: message }], isError: true };
      }
    });

    return server;
  }

  private register(name: string, description: string, inputSchema: Tool['inputSchema'], handler: ToolHandler): void {
    this.toolDefs.push({ name, description, inputSchema });
    this.toolHandlers.set(name, handler);
  }

  private json(data: unknown): CallToolResult {
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  }

  private ok(message: string): CallToolResult {
    return { content: [{ type: 'text' as const, text: message }] };
  }

  private err(message: string): CallToolResult {
    return { content: [{ type: 'text' as const, text: message }], isError: true };
  }

  /** Coerce loosely-typed tool args into the coupon item-restrictions shape. Empty/invalid → null. */
  private parseItemRestrictions(raw: unknown): { menuItemIds?: string[]; categoryIds?: string[] } | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const menuItemIds = Array.isArray(obj.menu_item_ids)
      ? obj.menu_item_ids.filter((x): x is string => typeof x === 'string')
      : undefined;
    const categoryIds = Array.isArray(obj.category_ids)
      ? obj.category_ids.filter((x): x is string => typeof x === 'string')
      : undefined;
    if (!menuItemIds?.length && !categoryIds?.length) return null;
    return { menuItemIds, categoryIds };
  }

  /** Coerce loosely-typed tool args into the BOGO freeItem shape. */
  private parseFreeItem(raw: unknown): { menuItemId: string; quantity: number } | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.menu_item_id !== 'string' || !obj.menu_item_id) return null;
    const quantity = typeof obj.quantity === 'number' && obj.quantity > 0 ? Math.floor(obj.quantity) : 1;
    return { menuItemId: obj.menu_item_id, quantity };
  }

  /** Verify a restaurant belongs to the org. Returns restaurant or throws. */
  private async verifyRestaurant(restaurantId: string, orgId: string) {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId: orgId },
    });
    if (!restaurant) throw new Error('Restaurant not found');
    return restaurant;
  }

  private registerTools(): void {
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  MENU INGESTION — Bootstrap a menu from URL, PDF, or photo
    //  Three explicit tools so the agent can pick based on source; all
    //  return a job ID with a draft, applied via ApplyMenuIngestionDraft.
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'IngestMenuFromUrl',
      "Bootstrap a restaurant's menu by crawling a URL — typically a /menu page on the restaurant's existing website. Returns a menu ingestion job ID with proposed categories and items. Call this when the user pastes a URL pointing at their menu. After this returns 'ready', call ApplyMenuIngestionDraft to write the categories + items.",
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
          url: { type: 'string', description: "URL of the page containing the menu (e.g. https://example.com/menu)." },
        },
        required: ['restaurant_id', 'url'],
      },
      async (args, ctx) => {
        const restaurantId = args.restaurant_id as string;
        const url = args.url as string;
        if (!restaurantId) return this.err('Missing restaurant_id');
        if (!url) return this.err('Missing url');
        try {
          const job = await this.menuIngestionService.ingestFromUrl(ctx.organization.id, restaurantId, url);
          if (job.status === 'failed') {
            return this.err(`Menu ingestion failed: ${job.errorMessage ?? 'unknown error'}`);
          }
          return this.json({
            jobId: job.id,
            status: job.status,
            categories: job.proposedCategories,
          });
        } catch (err) {
          return this.err(`Menu ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'IngestMenuFromPdf',
      "Bootstrap a restaurant's menu from a PDF file. Pass the public URL of the uploaded PDF (e.g. from /v1/uploads/menu-source). The PDF is sent directly to a vision-capable LLM that extracts categories, items, descriptions, and prices. Returns a menu ingestion job ID with proposed categories. After 'ready', call ApplyMenuIngestionDraft.",
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
          pdf_url: { type: 'string', description: 'Public URL of the uploaded PDF menu.' },
        },
        required: ['restaurant_id', 'pdf_url'],
      },
      async (args, ctx) => {
        const restaurantId = args.restaurant_id as string;
        const pdfUrl = args.pdf_url as string;
        if (!restaurantId) return this.err('Missing restaurant_id');
        if (!pdfUrl) return this.err('Missing pdf_url');
        try {
          const job = await this.menuIngestionService.ingestFromPdf(ctx.organization.id, restaurantId, pdfUrl);
          if (job.status === 'failed') {
            return this.err(`Menu ingestion failed: ${job.errorMessage ?? 'unknown error'}`);
          }
          return this.json({
            jobId: job.id,
            status: job.status,
            categories: job.proposedCategories,
          });
        } catch (err) {
          return this.err(`Menu ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'IngestMenuFromImage',
      "Bootstrap a restaurant's menu from a photo or image of the menu (e.g. phone photo, screenshot). Pass the public URL of the uploaded image. The image is sent to a vision LLM that reads the menu and extracts categories, items, and prices. Returns a menu ingestion job ID. After 'ready', call ApplyMenuIngestionDraft.",
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
          image_url: { type: 'string', description: 'Public URL of the uploaded menu image.' },
        },
        required: ['restaurant_id', 'image_url'],
      },
      async (args, ctx) => {
        const restaurantId = args.restaurant_id as string;
        const imageUrl = args.image_url as string;
        if (!restaurantId) return this.err('Missing restaurant_id');
        if (!imageUrl) return this.err('Missing image_url');
        try {
          const job = await this.menuIngestionService.ingestFromImage(ctx.organization.id, restaurantId, imageUrl);
          if (job.status === 'failed') {
            return this.err(`Menu ingestion failed: ${job.errorMessage ?? 'unknown error'}`);
          }
          return this.json({
            jobId: job.id,
            status: job.status,
            categories: job.proposedCategories,
          });
        } catch (err) {
          return this.err(`Menu ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'ApplyMenuIngestionDraft',
      "Apply a ready menu ingestion draft to the restaurant — writes proposed categories and items to the database. Categories matching an existing name (case-insensitive) are reused; new ones are created. Items are always created (re-running creates duplicates, by design). Call this after IngestMenuFromUrl/Pdf/Image returns 'ready' and the user confirms.",
      {
        type: 'object' as const,
        properties: {
          jobId: { type: 'string', description: 'ID returned by an IngestMenuFrom* call.' },
        },
        required: ['jobId'],
      },
      async (args, ctx) => {
        const jobId = args.jobId as string;
        if (!jobId) return this.err('Missing jobId');
        try {
          const result = await this.menuIngestionService.apply(ctx.organization.id, jobId);
          return this.ok(
            `Applied menu draft: created ${result.createdCategories} categor${result.createdCategories === 1 ? 'y' : 'ies'} and ${result.createdItems} item${result.createdItems === 1 ? '' : 's'}. Items with no extracted price were set to $0 — confirm prices with the restaurant before going live.`,
          );
        } catch (err) {
          return this.err(`Apply failed: ${(err as Error).message}`);
        }
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  MENU CATEGORIES — Read & Write
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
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
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const categories = await this.prisma.menuCategory.findMany({
          where: { restaurantId: args.restaurant_id as string },
          include: { _count: { select: { items: true } } },
          orderBy: { sortOrder: 'asc' },
        });
        return this.json(categories);
      },
    );

    this.register(
      'CreateMenuCategory',
      'Create a new menu category for a restaurant (e.g., Appetizers, Entrees, Drinks).',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID' },
          name: { type: 'string', description: 'Category name (e.g., "Appetizers")' },
          description: { type: 'string', description: 'Optional description' },
          sort_order: { type: 'number', description: 'Display order (lower = first). Default 0.' },
          image_url: { type: 'string', description: 'Optional category image URL' },
        },
        required: ['restaurant_id', 'name'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const category = await this.prisma.menuCategory.create({
          data: {
            restaurantId: args.restaurant_id as string,
            name: args.name as string,
            description: (args.description as string) ?? null,
            sortOrder: Number(args.sort_order) || 0,
            imageUrl: (args.image_url as string) ?? null,
          },
        });
        return this.ok(`Category "${category.name}" created (id: ${category.id})`);
      },
    );

    this.register(
      'UpdateMenuCategory',
      'Update an existing menu category.',
      {
        type: 'object' as const,
        properties: {
          category_id: { type: 'string', description: 'Category ID to update' },
          name: { type: 'string', description: 'New name' },
          description: { type: 'string', description: 'New description' },
          sort_order: { type: 'number', description: 'New display order' },
          image_url: { type: 'string', description: 'New image URL' },
          is_active: { type: 'boolean', description: 'Show/hide category' },
        },
        required: ['category_id'],
      },
      async (args, ctx) => {
        const category = await this.prisma.menuCategory.findFirst({
          where: { id: args.category_id as string, restaurant: { organizationId: ctx.organization.id } },
        });
        if (!category) return this.err('Category not found');
        const data: Record<string, unknown> = {};
        if (args.name !== undefined) data.name = args.name;
        if (args.description !== undefined) data.description = args.description;
        if (args.sort_order !== undefined) data.sortOrder = Number(args.sort_order);
        if (args.image_url !== undefined) data.imageUrl = args.image_url;
        if (args.is_active !== undefined) data.isActive = args.is_active;
        const updated = await this.prisma.menuCategory.update({ where: { id: category.id }, data });
        return this.ok(`Category "${updated.name}" updated`);
      },
    );

    this.register(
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
        const category = await this.prisma.menuCategory.findFirst({
          where: { id: args.category_id as string, restaurant: { organizationId: ctx.organization.id } },
        });
        if (!category) return this.err('Category not found');
        await this.prisma.menuCategory.delete({ where: { id: category.id } });
        return this.ok(`Category "${category.name}" deleted`);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  MENU ITEMS — Read & Write
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'ListMenuItems',
      'List menu items for the organization. Optionally filter by category or status.',
      {
        type: 'object' as const,
        properties: {
          category_id: { type: 'string', description: 'Filter by category ID (optional)' },
          status: { type: 'string', enum: ['ACTIVE', 'ARCHIVED', 'OUT_OF_STOCK'], description: 'Filter by status (optional)' },
          limit: { type: 'number', description: 'Max items to return (default 50)' },
        },
      },
      async (args, ctx) => {
        const where: Record<string, unknown> = { organizationId: ctx.organization.id };
        if (args.status) where.status = args.status;
        if (args.category_id) {
          where.categories = { some: { categoryId: args.category_id } };
        }
        const items = await this.prisma.menuItem.findMany({
          where,
          include: {
            categories: { include: { category: { select: { id: true, name: true } } } },
            modifierGroups: { include: { group: { include: { modifiers: true } } } },
          },
          orderBy: { name: 'asc' },
          take: Number(args.limit) || 50,
        });
        return this.json(items);
      },
    );

    this.register(
      'CreateMenuItem',
      'Create a new menu item (food/drink). Optionally assign to categories and modifier groups in the same call.',
      {
        type: 'object' as const,
        properties: {
          name: { type: 'string', description: 'Item name (e.g., "Margherita Pizza")' },
          description: { type: 'string', description: 'Item description' },
          price_in_cents: { type: 'number', description: 'Price in cents (1299 = $12.99)' },
          image_url: { type: 'string', description: 'Product image URL' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Tags like "vegetarian", "gluten-free", "spicy"' },
          calories: { type: 'number', description: 'Calorie count' },
          prep_time_min: { type: 'number', description: 'Estimated prep time in minutes' },
          tax_rate_percent: { type: 'number', description: 'Tax rate (5.0 = 5% GST). Default 0.' },
          category_ids: { type: 'array', items: { type: 'string' }, description: 'Category IDs to assign this item to' },
          modifier_group_ids: { type: 'array', items: { type: 'string' }, description: 'Modifier group IDs to attach' },
        },
        required: ['name', 'price_in_cents'],
      },
      async (args, ctx) => {
        const categoryIds = (args.category_ids as string[]) ?? [];
        const modifierGroupIds = (args.modifier_group_ids as string[]) ?? [];
        const item = await this.prisma.menuItem.create({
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
        return this.ok(`Item "${item.name}" created (id: ${item.id}, $${(item.priceInCents / 100).toFixed(2)})`);
      },
    );

    this.register(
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
        const item = await this.prisma.menuItem.findFirst({
          where: { id: args.item_id as string, organizationId: ctx.organization.id },
        });
        if (!item) return this.err('Item not found');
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
        const updated = await this.prisma.menuItem.update({ where: { id: item.id }, data });
        return this.ok(`Item "${updated.name}" updated`);
      },
    );

    this.register(
      'AssignItemToCategories',
      'Set which categories a menu item belongs to. Replaces existing assignments.',
      {
        type: 'object' as const,
        properties: {
          item_id: { type: 'string', description: 'Menu item ID' },
          category_ids: { type: 'array', items: { type: 'string' }, description: 'Category IDs to assign (replaces current)' },
        },
        required: ['item_id', 'category_ids'],
      },
      async (args, ctx) => {
        const item = await this.prisma.menuItem.findFirst({
          where: { id: args.item_id as string, organizationId: ctx.organization.id },
        });
        if (!item) return this.err('Item not found');
        const categoryIds = args.category_ids as string[];
        await this.prisma.$transaction([
          this.prisma.menuCategoryItem.deleteMany({ where: { itemId: item.id } }),
          ...categoryIds.map((cid, i) =>
            this.prisma.menuCategoryItem.create({
              data: { categoryId: cid, itemId: item.id, sortOrder: i },
            }),
          ),
        ]);
        return this.ok(`Item "${item.name}" assigned to ${categoryIds.length} categories`);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  MODIFIER GROUPS & MODIFIERS — Read & Write
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'ListModifierGroups',
      'List all modifier groups for the organization with their modifiers.',
      {
        type: 'object' as const,
        properties: {},
      },
      async (_args, ctx) => {
        const groups = await this.prisma.modifierGroup.findMany({
          where: { organizationId: ctx.organization.id },
          include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
          orderBy: { name: 'asc' },
        });
        return this.json(groups);
      },
    );

    this.register(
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
        const modifiers = (args.modifiers as Array<{ name: string; price_in_cents?: number; is_default?: boolean }>) ?? [];
        const itemIds = (args.item_ids as string[]) ?? [];
        const group = await this.prisma.modifierGroup.create({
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
        return this.ok(
          `Modifier group "${group.name}" created (id: ${group.id}) with ${group.modifiers.length} modifiers, attached to ${itemIds.length} items`,
        );
      },
    );

    this.register(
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
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.group_id as string, organizationId: ctx.organization.id },
        });
        if (!group) return this.err('Modifier group not found');
        const data: Record<string, unknown> = {};
        if (args.name !== undefined) data.name = args.name;
        if (args.description !== undefined) data.description = args.description;
        if (args.min_selections !== undefined) data.minSelections = Number(args.min_selections);
        if (args.max_selections !== undefined) data.maxSelections = Number(args.max_selections);
        const updated = await this.prisma.modifierGroup.update({ where: { id: group.id }, data });
        return this.ok(`Modifier group "${updated.name}" updated`);
      },
    );

    this.register(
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
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.group_id as string, organizationId: ctx.organization.id },
        });
        if (!group) return this.err('Modifier group not found');
        const maxSort = await this.prisma.modifier.aggregate({
          where: { groupId: group.id },
          _max: { sortOrder: true },
        });
        const modifier = await this.prisma.modifier.create({
          data: {
            groupId: group.id,
            name: args.name as string,
            priceInCents: Number(args.price_in_cents) || 0,
            isDefault: (args.is_default as boolean) ?? false,
            sortOrder: (maxSort._max.sortOrder ?? -1) + 1,
          },
        });
        return this.ok(`Modifier "${modifier.name}" added to "${group.name}" (id: ${modifier.id})`);
      },
    );

    this.register(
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
        const modifier = await this.prisma.modifier.findFirst({
          where: { id: args.modifier_id as string, group: { organizationId: ctx.organization.id } },
        });
        if (!modifier) return this.err('Modifier not found');
        const data: Record<string, unknown> = {};
        if (args.name !== undefined) data.name = args.name;
        if (args.price_in_cents !== undefined) data.priceInCents = Number(args.price_in_cents);
        if (args.is_default !== undefined) data.isDefault = args.is_default;
        if (args.is_available !== undefined) data.isAvailable = args.is_available;
        const updated = await this.prisma.modifier.update({ where: { id: modifier.id }, data });
        return this.ok(`Modifier "${updated.name}" updated`);
      },
    );

    this.register(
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
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.group_id as string, organizationId: ctx.organization.id },
        });
        if (!group) return this.err('Modifier group not found');
        const itemIds = args.item_ids as string[];
        let attached = 0;
        for (const itemId of itemIds) {
          const exists = await this.prisma.menuItemModifierGroup.findUnique({
            where: { itemId_groupId: { itemId, groupId: group.id } },
          });
          if (!exists) {
            await this.prisma.menuItemModifierGroup.create({
              data: { itemId, groupId: group.id, sortOrder: 0 },
            });
            attached++;
          }
        }
        return this.ok(`Modifier group "${group.name}" attached to ${attached} new items (${itemIds.length - attached} already had it)`);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  RESTAURANT — Read & Write
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'ListRestaurants',
      'List all restaurants/locations for the organization.',
      {
        type: 'object' as const,
        properties: {},
      },
      async (_args, ctx) => {
        const restaurants = await this.prisma.restaurant.findMany({
          where: { organizationId: ctx.organization.id },
          include: {
            _count: { select: { orders: true, menuCategories: true } },
          },
          orderBy: { name: 'asc' },
        });
        return this.json(restaurants);
      },
    );

    this.register(
      'UpdateRestaurant',
      'Update restaurant details — name, contact info, address, delivery settings.',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID' },
          name: { type: 'string' },
          phone: { type: 'string' },
          email: { type: 'string' },
          address: { type: 'string' },
          city: { type: 'string' },
          province: { type: 'string' },
          postal_code: { type: 'string' },
          timezone: { type: 'string' },
          is_active: { type: 'boolean' },
          delivery_enabled: { type: 'boolean' },
          delivery_offset_mode: {
            type: 'string',
            enum: ['PASSTHROUGH', 'ABSORB_ALL', 'FIXED_OFFSET', 'FREE_OVER_THRESHOLD'],
            description: 'How to apply restaurant offset to DoorDash delivery quote.',
          },
          delivery_offset_amount_in_cents: {
            type: 'number',
            description: 'For FIXED_OFFSET: amount restaurant absorbs. For FREE_OVER_THRESHOLD: subtotal threshold for free delivery.',
          },
        },
        required: ['restaurant_id'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const data: Record<string, unknown> = {};
        if (args.name !== undefined) data.name = args.name;
        if (args.phone !== undefined) data.phone = args.phone;
        if (args.email !== undefined) data.email = args.email;
        if (args.address !== undefined) data.address = args.address;
        if (args.city !== undefined) data.city = args.city;
        if (args.province !== undefined) data.province = args.province;
        if (args.postal_code !== undefined) data.postalCode = args.postal_code;
        if (args.timezone !== undefined) data.timezone = args.timezone;
        if (args.is_active !== undefined) data.isActive = args.is_active;
        if (args.delivery_enabled !== undefined) data.deliveryEnabled = args.delivery_enabled;
        if (args.delivery_offset_mode !== undefined) data.deliveryOffsetMode = args.delivery_offset_mode;
        if (args.delivery_offset_amount_in_cents !== undefined) data.deliveryOffsetAmountInCents = args.delivery_offset_amount_in_cents;
        const updated = await this.prisma.restaurant.update({ where: { id: args.restaurant_id as string }, data });
        return this.ok(`Restaurant "${updated.name}" updated`);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  OPERATING HOURS
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'ListOperatingHours',
      'List operating hours for a restaurant.',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID' },
        },
        required: ['restaurant_id'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const hours = await this.prisma.operatingHour.findMany({
          where: { restaurantId: args.restaurant_id as string },
          orderBy: { dayOfWeek: 'asc' },
        });
        return this.json(hours);
      },
    );

    this.register(
      'SetOperatingHours',
      'Set operating hours for a restaurant. Provide all days — this replaces existing hours.',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID' },
          hours: {
            type: 'array',
            description: 'Operating hours per day',
            items: {
              type: 'object',
              properties: {
                day: { type: 'string', enum: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] },
                open_time: { type: 'string', description: 'Opening time in 24h format (e.g., "09:00")' },
                close_time: { type: 'string', description: 'Closing time in 24h format (e.g., "22:00")' },
                is_delivery: { type: 'boolean', description: 'Delivery available? Default true.' },
                is_pickup: { type: 'boolean', description: 'Pickup available? Default true.' },
                is_dine_in: { type: 'boolean', description: 'Dine-in available? Default false.' },
              },
              required: ['day', 'open_time', 'close_time'],
            },
          },
        },
        required: ['restaurant_id', 'hours'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const hours = args.hours as Array<{
          day: string; open_time: string; close_time: string;
          is_delivery?: boolean; is_pickup?: boolean; is_dine_in?: boolean;
        }>;
        await this.prisma.$transaction([
          this.prisma.operatingHour.deleteMany({ where: { restaurantId: args.restaurant_id as string } }),
          ...hours.map((h) =>
            this.prisma.operatingHour.create({
              data: {
                restaurantId: args.restaurant_id as string,
                dayOfWeek: h.day as any,
                openTime: h.open_time,
                closeTime: h.close_time,
                isDelivery: h.is_delivery ?? true,
                isPickup: h.is_pickup ?? true,
                isDineIn: h.is_dine_in ?? false,
              },
            }),
          ),
        ]);
        return this.ok(`Operating hours set for ${hours.length} days`);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  STOREFRONT
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'GetStorefront',
      'Get the storefront configuration for the organization.',
      {
        type: 'object' as const,
        properties: {},
      },
      async (_args, ctx) => {
        const storefront = await this.prisma.storefront.findUnique({
          where: { organizationId: ctx.organization.id },
        });
        if (!storefront) return this.ok('No storefront configured yet. Use UpdateStorefront to create one.');
        return this.json(storefront);
      },
    );

    this.register(
      'UpdateStorefront',
      'Create or update the storefront configuration — subdomain, domain, theme, sections, SEO, live status. Sections define the page layout (hero, about, menu, etc.).',
      {
        type: 'object' as const,
        properties: {
          subdomain: { type: 'string', description: 'URL-friendly subdomain (e.g., "joes-burgers" → joes-burgers.courier.ca)' },
          custom_domain: { type: 'string', description: 'Custom domain (e.g., "order.joesburgers.ca")' },
          theme: {
            type: 'object',
            description: 'Global theme settings applied across all sections.',
            properties: {
              primaryColor: { type: 'string', description: 'Main brand color (hex). Used for headings, buttons, accents.' },
              secondaryColor: { type: 'string', description: 'Secondary brand color (hex).' },
              backgroundColor: { type: 'string', description: 'Page background color (hex).' },
              textColor: { type: 'string', description: 'Body text color (hex).' },
              accentColor: { type: 'string', description: 'Accent color for highlights, badges, CTAs (hex).' },
              headingFont: { type: 'string', description: 'Google Fonts name for headings (e.g., "Playfair Display").' },
              bodyFont: { type: 'string', description: 'Google Fonts name for body text (e.g., "Inter").' },
              heroImageUrl: { type: 'string', description: 'URL for the hero background image.' },
              borderRadius: { type: 'string', enum: ['none', 'sm', 'md', 'lg', 'full'], description: 'Border radius style for cards and buttons.' },
              spacing: { type: 'string', enum: ['compact', 'normal', 'spacious'], description: 'Overall spacing density.' },
            },
          },
          sections: {
            type: 'array',
            description: 'Page sections in display order. Must include exactly one section with type "menu". Each section has a type, unique id, and props object.',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Unique section ID (e.g., "hero-1", "about-1").' },
                type: {
                  type: 'string',
                  enum: [
                    'hero',
                    'about',
                    'featured',
                    'menu',
                    'cta',
                    'gallery',
                    'hours',
                    'footer',
                    'testimonials',
                    'faq',
                    'reservation',
                    'split_hero',
                    'image_grid',
                  ],
                  description: 'Section type.',
                },
                props: {
                  type: 'object',
                  description:
                    'Section-specific configuration. See the storefront prompt for the full prop schema per section type (hero, about, featured, menu, cta, gallery, hours, footer, testimonials, faq, reservation, split_hero, image_grid).',
                },
              },
              required: ['id', 'type', 'props'],
            },
          },
          seo_title: { type: 'string', description: 'Page title for SEO' },
          seo_description: { type: 'string', description: 'Meta description for SEO' },
          favicon_url: { type: 'string' },
          is_live: { type: 'boolean', description: 'Set to true to make the storefront publicly accessible' },
        },
      },
      async (args, ctx) => {
        const data: Record<string, unknown> = {};
        if (args.subdomain !== undefined) data.subdomain = args.subdomain;
        if (args.custom_domain !== undefined) data.customDomain = args.custom_domain;
        if (args.theme !== undefined) data.theme = args.theme;
        if (args.sections !== undefined) data.sections = args.sections;
        if (args.seo_title !== undefined) data.seoTitle = args.seo_title;
        if (args.seo_description !== undefined) data.seoDescription = args.seo_description;
        if (args.favicon_url !== undefined) data.faviconUrl = args.favicon_url;
        if (args.is_live !== undefined) data.isLive = args.is_live;

        const storefront = await this.prisma.storefront.upsert({
          where: { organizationId: ctx.organization.id },
          create: {
            organizationId: ctx.organization.id,
            subdomain: (args.subdomain as string) ?? ctx.organization.id,
            ...data,
          },
          update: data,
        });
        return this.ok(`Storefront updated (subdomain: ${storefront.subdomain}, live: ${storefront.isLive}, sections: ${Array.isArray(args.sections) ? args.sections.length : 'unchanged'})`);
      },
    );

    this.register(
      'ConnectCustomDomain',
      "Connect a custom domain (e.g. order.theirbiz.com) to this storefront via Cloudflare for SaaS. Registers the hostname with Cloudflare, persists the registration, and returns CNAME instructions the restaurant must set at their DNS provider. SSL is provisioned automatically once DNS resolves (usually 5-15 min). Use when a restaurant says they want to use their own domain.",
      {
        type: 'object' as const,
        properties: {
          domain: {
            type: 'string',
            description: 'The custom hostname (e.g. "order.joesburgers.ca"). No protocol, no path.',
          },
        },
        required: ['domain'],
      },
      async (args, ctx) => {
        const domain = (args.domain as string)?.trim().toLowerCase();
        if (!domain) return this.err('Missing domain');
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
          return this.err('Invalid domain format');
        }
        if (!this.customDomainService.isConfigured()) {
          return this.err(
            'Cloudflare for SaaS is not configured on this server. Ask the operator to set CF_ZONE_ID, CF_API_TOKEN, and CF_FALLBACK_HOSTNAME.',
          );
        }
        try {
          const result = await this.customDomainService.register(domain);
          await this.prisma.storefront.upsert({
            where: { organizationId: ctx.organization.id },
            create: {
              organizationId: ctx.organization.id,
              subdomain: ctx.organization.id,
              customDomain: domain,
              customDomainCfHostnameId: result.cfHostnameId,
              customDomainStatus: result.status.phase,
              customDomainCheckedAt: new Date(),
            },
            update: {
              customDomain: domain,
              customDomainCfHostnameId: result.cfHostnameId,
              customDomainStatus: result.status.phase,
              customDomainCheckedAt: new Date(),
            },
          });
          return this.json({
            domain,
            phase: result.status.phase,
            cnameInstructions: {
              recordType: 'CNAME',
              name: domain,
              target: result.cnameTarget,
              note: `At ${domain}'s DNS provider, add a CNAME record from ${domain} to ${result.cnameTarget}. SSL is auto-provisioned once DNS resolves; allow up to 15 minutes.`,
            },
          });
        } catch (err) {
          return this.err(`ConnectCustomDomain failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'CheckCustomDomainStatus',
      "Re-poll Cloudflare for the current status of this storefront's custom domain. Returns one of: pending_dns (CNAME not propagated yet), pending_ssl (DNS resolved, cert being issued), active (live with SSL), error.",
      {
        type: 'object' as const,
        properties: {},
      },
      async (_args, ctx) => {
        const sf = await this.prisma.storefront.findUnique({
          where: { organizationId: ctx.organization.id },
        });
        if (!sf?.customDomain || !sf.customDomainCfHostnameId) {
          return this.ok('No custom domain connected. Use ConnectCustomDomain first.');
        }
        if (!this.customDomainService.isConfigured()) {
          return this.json({
            domain: sf.customDomain,
            phase: sf.customDomainStatus,
            note: 'Cloudflare for SaaS not configured on server; returning last-known status.',
          });
        }
        try {
          const status = await this.customDomainService.getStatus(sf.customDomainCfHostnameId);
          if (status.phase !== sf.customDomainStatus) {
            await this.prisma.storefront.update({
              where: { organizationId: ctx.organization.id },
              data: { customDomainStatus: status.phase, customDomainCheckedAt: new Date() },
            });
          }
          return this.json({ domain: sf.customDomain, ...status });
        } catch (err) {
          return this.err(`Status check failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'DisconnectCustomDomain',
      'Remove the custom domain registration from Cloudflare and clear the local record. The restaurant can still reach the storefront on their *.runyourtable.com subdomain.',
      {
        type: 'object' as const,
        properties: {},
      },
      async (_args, ctx) => {
        const sf = await this.prisma.storefront.findUnique({
          where: { organizationId: ctx.organization.id },
        });
        if (!sf?.customDomainCfHostnameId) return this.ok('No custom domain to disconnect.');
        if (this.customDomainService.isConfigured()) {
          try {
            await this.customDomainService.unregister(sf.customDomainCfHostnameId);
          } catch {
            // Continue clearing local state even if CF cleanup fails — operator can retry.
          }
        }
        await this.prisma.storefront.update({
          where: { organizationId: ctx.organization.id },
          data: {
            customDomain: null,
            customDomainCfHostnameId: null,
            customDomainStatus: null,
            customDomainCheckedAt: null,
          },
        });
        return this.ok('Custom domain disconnected.');
      },
    );

    this.register(
      'IngestSiteFromUrl',
      "Start crawling a restaurant's existing website and extracting storefront content (brand, about, hours, contact, images, theme). Returns immediately with a jobId. Does NOT extract menu items (the menu agent handles that). To get the result, call GetIngestionJob once with the returned jobId — that tool LONG-POLLS server-side (~25s per call) so you typically don't need to call it more than once or twice. Total ingestion runtime is 30-90 seconds. Once GetIngestionJob returns status 'ready', call ApplyIngestedDraft to write the proposal into the storefront.",
      {
        type: 'object' as const,
        properties: {
          url: {
            type: 'string',
            description: "The restaurant's existing site URL (e.g. https://joesburgers.ca). Homepage works best.",
          },
        },
        required: ['url'],
      },
      async (args, ctx) => {
        const url = args.url as string;
        if (!url) return this.err('Missing url');
        try {
          const job = await this.ingestionService.start(ctx.organization.id, url);
          return this.json({
            jobId: job.id,
            status: job.status,
            pollWith: 'GetIngestionJob',
            note: 'Call GetIngestionJob with this jobId. That tool long-polls server-side (~25s) and usually returns the final result on the first call.',
          });
        } catch (err) {
          return this.err(`Ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'GetIngestionJob',
      "Wait for and return the result of a storefront ingestion job started by IngestSiteFromUrl. By default this LONG-POLLS: the call blocks server-side for up to ~25 seconds, returning the moment the job reaches a terminal state (ready / failed / applied). For a typical ingestion you only need to call this once or twice total — not every 3 seconds. If you get back a non-terminal status (still crawling/extracting), just call GetIngestionJob again with the same jobId to continue waiting.",
      {
        type: 'object' as const,
        properties: {
          jobId: { type: 'string', description: 'ID returned by IngestSiteFromUrl.' },
        },
        required: ['jobId'],
      },
      async (args, ctx) => {
        const jobId = args.jobId as string;
        if (!jobId) return this.err('Missing jobId');
        try {
          const job = await this.ingestionService.getJob(ctx.organization.id, jobId, {
            waitForCompletion: true,
          });
          if (job.status === 'failed') {
            return this.json({
              jobId: job.id,
              status: 'failed',
              error: job.errorMessage ?? 'unknown error',
            });
          }
          if (job.status === 'ready' || job.status === 'applied') {
            return this.json({
              jobId: job.id,
              status: job.status,
              sections: job.proposedSections,
              theme: job.proposedTheme,
            });
          }
          // Still crawling / extracting after the server-side wait elapsed.
          // Agent should call this tool again to continue waiting.
          return this.json({
            jobId: job.id,
            status: job.status,
            note: 'Still working after the server-side wait. Call GetIngestionJob again with the same jobId to continue waiting.',
          });
        } catch (err) {
          return this.err(`GetIngestionJob failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'ApplyIngestedDraft',
      "Apply a previously-prepared ingestion draft to the storefront — writes proposedSections + proposedTheme into Storefront. Menu items are intentionally NOT auto-applied (they need human review for pricing/modifiers). Call this after the user reviews the IngestSiteFromUrl output and confirms.",
      {
        type: 'object' as const,
        properties: {
          jobId: { type: 'string', description: 'ID returned by IngestSiteFromUrl.' },
        },
        required: ['jobId'],
      },
      async (args, ctx) => {
        const jobId = args.jobId as string;
        if (!jobId) return this.err('Missing jobId');
        try {
          const job = await this.ingestionService.apply(ctx.organization.id, jobId);
          return this.ok(`Applied ingestion draft (${(job.proposedSections as unknown[] | null)?.length ?? 0} sections). Storefront is updated but still in draft mode — set is_live: true via UpdateStorefront when ready.`);
        } catch (err) {
          return this.err(`Apply failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'UploadImageFromUrl',
      'Download an image from a public URL and re-host it on our CDN. Returns the canonical URL to use in storefront sections (hero, gallery, image_grid, etc). Use this for any image the user pastes a URL for so the storefront does not depend on third-party CDNs.',
      {
        type: 'object' as const,
        properties: {
          url: {
            type: 'string',
            description: 'Public http(s) URL of the source image. Max 5 MB; must be JPEG/PNG/WebP/GIF/SVG.',
          },
        },
        required: ['url'],
      },
      async (args, ctx) => {
        const sourceUrl = args.url as string;
        if (!sourceUrl) return this.err('Missing url');
        try {
          const url = await this.uploadsService.uploadFromUrl(ctx.organization.id, sourceUrl);
          return this.json({ url });
        } catch (err) {
          return this.err(`Upload failed: ${(err as Error).message}`);
        }
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  COUPONS / PROMOS — Drafts (agent never writes directly)
    //  CreateCouponDraft / UpdateCouponDraft stage a draft in the cache; the
    //  operator confirms in the dashboard, which calls POST /v1/coupons/confirm.
    //  The agent's tool call returns a draft preview, never a written record.
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'ListCoupons',
      'List existing coupons/promos for this organization. Returns active and inactive coupons with discount type, code, usage count, and expiry.',
      {
        type: 'object' as const,
        properties: {},
      },
      async (_args, ctx) => {
        const coupons = await this.couponsService.list(ctx.organization.id);
        return this.json(coupons);
      },
    );

    this.register(
      'CreateCouponDraft',
      'Stage a NEW coupon as a draft. Does NOT create the coupon — it returns a draft object the operator must confirm in the dashboard. Always tell the user the draft is staged and they need to click Confirm. Codes are auto-uppercased and must match /^[A-Z0-9_-]{3,32}$/. If the user did not specify a code, omit it and one will be generated. Use BOGO with free_item for "buy X get Y free" promos. Use item_restrictions to scope the discount to specific menu items or categories.',
      {
        type: 'object' as const,
        properties: {
          code: {
            type: 'string',
            description: 'Customer-facing code, e.g. WELCOME20. Optional — auto-generated if omitted.',
          },
          description: {
            type: 'string',
            description: 'Internal note about what this promo is for (not shown to customers).',
          },
          discount_type: {
            type: 'string',
            enum: ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'],
            description: 'PERCENTAGE = % off subtotal. FIXED_AMOUNT = flat dollars off (in cents). BOGO = buy-X-get-Y; pair with free_item.',
          },
          discount_value: {
            type: 'number',
            description: 'For PERCENTAGE: integer 1-100 (20 = 20% off). For FIXED_AMOUNT: cents (1000 = $10.00). For BOGO: integer 1-100 (% off the free item; use 100 for "free").',
          },
          min_order_in_cents: {
            type: 'number',
            description: 'Minimum subtotal in cents required to redeem. Optional.',
          },
          max_usages: {
            type: 'number',
            description: 'Total redemptions allowed before the coupon stops working. Optional (null = unlimited).',
          },
          per_customer_limit: {
            type: 'number',
            description: 'How many times a single customer may redeem. Default 1 unless the user explicitly says otherwise.',
          },
          item_restrictions: {
            type: 'object',
            description: 'Restricts which items the discount applies to. Omit for whole-order discounts. menuItemIds and categoryIds must be valid IDs from this org.',
            properties: {
              menu_item_ids: { type: 'array', items: { type: 'string' } },
              category_ids: { type: 'array', items: { type: 'string' } },
            },
          },
          free_item: {
            type: 'object',
            description: 'For BOGO only — identifies the discounted item. Required when discount_type is BOGO.',
            properties: {
              menu_item_id: { type: 'string' },
              quantity: { type: 'number', description: 'How many of this item are discounted. Default 1.' },
            },
            required: ['menu_item_id'],
          },
          starts_at: {
            type: 'string',
            description: 'ISO-8601 datetime when the promo becomes redeemable. Optional (default: immediately).',
          },
          expires_at: {
            type: 'string',
            description: 'ISO-8601 datetime when the promo stops working. Encourage the user to set one.',
          },
        },
        required: ['discount_type', 'discount_value'],
      },
      async (args, ctx) => {
        const draft = await this.couponsService.createDraft(ctx.organization.id, {
          code: args.code as string | undefined,
          description: args.description as string | undefined,
          discountType: args.discount_type as 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO',
          discountValue: Number(args.discount_value),
          minOrderInCents: args.min_order_in_cents != null ? Number(args.min_order_in_cents) : undefined,
          maxUsages: args.max_usages != null ? Number(args.max_usages) : undefined,
          perCustomerLimit: args.per_customer_limit != null ? Number(args.per_customer_limit) : undefined,
          itemRestrictions: this.parseItemRestrictions(args.item_restrictions),
          freeItem: this.parseFreeItem(args.free_item),
          startsAt: (args.starts_at as string | undefined) ?? undefined,
          expiresAt: (args.expires_at as string | undefined) ?? undefined,
        });
        return this.json(draft);
      },
    );

    this.register(
      'UpdateCouponDraft',
      'Stage an UPDATE to an existing coupon as a draft. Does NOT modify the coupon — it returns a draft the operator must confirm. Use when the user asks to tweak an existing promo ("change WELCOME20 to expire end of June"). Pass coupon_id of the existing record. Only fields you provide are changed; other fields keep their existing values.',
      {
        type: 'object' as const,
        properties: {
          coupon_id: { type: 'string', description: 'ID of the existing coupon to update' },
          code: { type: 'string', description: 'New code, optional. Same format rules as CreateCouponDraft.' },
          description: { type: 'string' },
          discount_type: { type: 'string', enum: ['PERCENTAGE', 'FIXED_AMOUNT', 'BOGO'] },
          discount_value: { type: 'number' },
          min_order_in_cents: { type: 'number' },
          max_usages: { type: 'number' },
          per_customer_limit: { type: 'number' },
          item_restrictions: {
            type: 'object',
            properties: {
              menu_item_ids: { type: 'array', items: { type: 'string' } },
              category_ids: { type: 'array', items: { type: 'string' } },
            },
          },
          free_item: {
            type: 'object',
            properties: {
              menu_item_id: { type: 'string' },
              quantity: { type: 'number' },
            },
            required: ['menu_item_id'],
          },
          starts_at: { type: 'string' },
          expires_at: { type: 'string' },
        },
        required: ['coupon_id'],
      },
      async (args, ctx) => {
        const couponId = args.coupon_id as string;
        const existing = await this.prisma.coupon.findFirst({
          where: { id: couponId, organizationId: ctx.organization.id },
        });
        if (!existing) return this.err('Coupon not found');

        const newRestrictions = args.item_restrictions !== undefined
          ? this.parseItemRestrictions(args.item_restrictions)
          : (existing.itemRestrictions as { menuItemIds?: string[]; categoryIds?: string[] } | null);
        const newFreeItem = args.free_item !== undefined
          ? this.parseFreeItem(args.free_item)
          : (existing.freeItem as { menuItemId: string; quantity: number } | null);

        const draft = await this.couponsService.createDraft(ctx.organization.id, {
          updateOfCouponId: existing.id,
          code: (args.code as string | undefined) ?? existing.code,
          description: (args.description as string | undefined) ?? existing.description ?? undefined,
          discountType: (args.discount_type as 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO') ?? existing.discountType,
          discountValue: args.discount_value != null ? Number(args.discount_value) : existing.discountValue,
          minOrderInCents:
            args.min_order_in_cents != null ? Number(args.min_order_in_cents) : existing.minOrderInCents,
          maxUsages: args.max_usages != null ? Number(args.max_usages) : existing.maxUsages,
          perCustomerLimit:
            args.per_customer_limit != null ? Number(args.per_customer_limit) : existing.perCustomerLimit,
          itemRestrictions: newRestrictions,
          freeItem: newFreeItem,
          startsAt: (args.starts_at as string | undefined) ?? existing.startsAt?.toISOString() ?? undefined,
          expiresAt: (args.expires_at as string | undefined) ?? existing.expiresAt?.toISOString() ?? undefined,
        });
        return this.json(draft);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  ORDERS — Read
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'ListOrders',
      'List orders for a restaurant. Optionally filter by status.',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID' },
          status: { type: 'string', description: 'Filter by order status (optional)' },
          limit: { type: 'number', description: 'Max orders to return (default 20)' },
        },
        required: ['restaurant_id'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const where: Record<string, unknown> = { restaurantId: args.restaurant_id };
        if (args.status) where.status = args.status;
        const orders = await this.prisma.order.findMany({
          where,
          include: {
            items: { include: { modifiers: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: Number(args.limit) || 20,
        });
        return this.json(orders);
      },
    );

    this.register(
      'GetOrder',
      'Get a single order by ID with full details.',
      {
        type: 'object' as const,
        properties: {
          order_id: { type: 'string', description: 'Order ID' },
        },
        required: ['order_id'],
      },
      async (args, ctx) => {
        const order = await this.prisma.order.findFirst({
          where: {
            id: args.order_id as string,
            restaurant: { organizationId: ctx.organization.id },
          },
          include: {
            items: { include: { modifiers: true } },
            restaurant: true,
            customer: true,
            couponUsages: { include: { coupon: true } },
          },
        });
        if (!order) return this.err('Order not found');
        return this.json(order);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  COURIER — Read-only (DoorDash). Agent does NOT autonomously create or
    //  cancel deliveries; those have customer-facing side effects.
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'GetDeliveryQuote',
      'Get a DoorDash delivery quote (courier cost + customer-facing fee after restaurant offset). Read-only.',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string' },
          delivery_address: { type: 'string', description: 'Single-line dropoff address' },
          delivery_lat: { type: 'number' },
          delivery_lng: { type: 'number' },
          subtotal_in_cents: { type: 'number' },
          dropoff_phone: { type: 'string' },
        },
        required: ['restaurant_id', 'delivery_address', 'delivery_lat', 'delivery_lng', 'subtotal_in_cents', 'dropoff_phone'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const quote = await this.dispatchService.getDeliveryQuote(
          args.restaurant_id as string,
          args.delivery_address as string,
          args.delivery_lat as number,
          args.delivery_lng as number,
          args.subtotal_in_cents as number,
          args.dropoff_phone as string,
        );
        return this.json(quote);
      },
    );

    this.register(
      'GetDelivery',
      "Get the courier delivery status and tracking URL for an order. Returns null if the order hasn't been dispatched yet.",
      {
        type: 'object' as const,
        properties: {
          order_id: { type: 'string' },
        },
        required: ['order_id'],
      },
      async (args, ctx) => {
        const order = await this.prisma.order.findFirst({
          where: { id: args.order_id as string, restaurant: { organizationId: ctx.organization.id } },
          select: {
            id: true,
            status: true,
            courierExternalId: true,
            courierTrackingUrl: true,
            courierCostInCents: true,
            deliveryFeeInCents: true,
            pickedUpAt: true,
            deliveredAt: true,
          },
        });
        if (!order) return this.err('Order not found');
        return this.json(order);
      },
    );

    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
    //  UTILITY
    // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

    this.register(
      'SubmitFeedback',
      'Submit a bug report or feature request about the platform.',
      {
        type: 'object' as const,
        properties: {
          type: { type: 'string', enum: ['bug', 'feature_request'], description: 'Type of feedback' },
          title: { type: 'string', description: 'Short summary' },
          description: { type: 'string', description: 'Detailed explanation' },
          context: { type: 'string', description: 'What you were doing when this came up' },
        },
        required: ['type', 'title', 'description'],
      },
      async (args, ctx) => {
        const feedback = await this.feedbackService.create(ctx.organization.id, ctx.userId ?? null, {
          type: args.type as 'bug' | 'feature_request',
          title: args.title as string,
          description: args.description as string,
          context: (args.context as string) ?? undefined,
          sessionId: ctx.sessionId,
        });
        return this.ok(`Feedback submitted (id: ${feedback.id}). Thank you!`);
      },
    );
  }
}
