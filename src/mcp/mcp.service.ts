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
import { StorefrontsService, type StorefrontContentPatch } from '../storefronts/storefronts.service';
import { CouponsService } from '../coupons/coupons.service';
import { MenuIngestionService } from '../menu-ingestion/menu-ingestion.service';
import { MenuChangeSetService } from '../menu/menu-change-set.service';
import { validateAvailabilityWindow } from '../menu/menu-availability';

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
    private readonly storefrontsService: StorefrontsService,
    private readonly couponsService: CouponsService,
    private readonly menuIngestionService: MenuIngestionService,
    private readonly menuChangeSetService: MenuChangeSetService,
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
    const server = new Server({ name: 'runyourtable', version: '1.0.0' }, { capabilities: { tools: {} } });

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

  /** Coerce loosely-typed tool args into the customer_eligibility shape. */
  private parseCustomerEligibility(raw: unknown): {
    requireMember?: boolean;
    firstOrderOnly?: boolean;
    minLifetimeOrders?: number;
    minLoyaltyPoints?: number;
  } | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const result: {
      requireMember?: boolean;
      firstOrderOnly?: boolean;
      minLifetimeOrders?: number;
      minLoyaltyPoints?: number;
    } = {};
    if (obj.require_member === true) result.requireMember = true;
    if (obj.first_order_only === true) result.firstOrderOnly = true;
    if (typeof obj.min_lifetime_orders === 'number' && obj.min_lifetime_orders > 0) {
      result.minLifetimeOrders = Math.floor(obj.min_lifetime_orders);
    }
    if (typeof obj.min_loyalty_points === 'number' && obj.min_loyalty_points > 0) {
      result.minLoyaltyPoints = Math.floor(obj.min_loyalty_points);
    }
    if (Object.keys(result).length === 0) return null;
    return result;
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
      "Bootstrap a restaurant's menu by crawling a URL — typically a /menu page on the restaurant's existing website. Returns a jobId immediately (status: 'extracting'); the crawl + LLM extraction runs in the background and takes 30-180s. Call GetMenuIngestionJob with the jobId to wait for completion (long-polls ~25s). After it returns 'ready', call ApplyMenuIngestionDraft to write the categories + items.",
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID to bootstrap the menu into.' },
          url: { type: 'string', description: 'URL of the page containing the menu (e.g. https://example.com/menu).' },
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
          return this.json({
            jobId: job.id,
            status: job.status,
            pollWith: 'GetMenuIngestionJob',
            note: 'Call GetMenuIngestionJob with this jobId to wait for extraction to finish.',
          });
        } catch (err) {
          return this.err(`Menu ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'IngestMenuFromPdf',
      "Bootstrap a restaurant's menu from a PDF file. Pass the public URL of the uploaded PDF (e.g. from /v1/uploads/menu-source). The PDF is sent directly to a vision-capable LLM that extracts categories, items, descriptions, and prices. Returns a jobId immediately (status: 'extracting'); extraction runs in the background. Call GetMenuIngestionJob with the jobId to wait for completion. After 'ready', call ApplyMenuIngestionDraft.",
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
          return this.json({
            jobId: job.id,
            status: job.status,
            pollWith: 'GetMenuIngestionJob',
            note: 'Call GetMenuIngestionJob with this jobId to wait for extraction to finish.',
          });
        } catch (err) {
          return this.err(`Menu ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'IngestMenuFromImage',
      "Bootstrap a restaurant's menu from a photo or image of the menu (e.g. phone photo, screenshot). Pass the public URL of the uploaded image. The image is sent to a vision LLM that reads the menu and extracts categories, items, and prices. Returns a jobId immediately (status: 'extracting'); extraction runs in the background. Call GetMenuIngestionJob with the jobId to wait for completion. After 'ready', call ApplyMenuIngestionDraft.",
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
          return this.json({
            jobId: job.id,
            status: job.status,
            pollWith: 'GetMenuIngestionJob',
            note: 'Call GetMenuIngestionJob with this jobId to wait for extraction to finish.',
          });
        } catch (err) {
          return this.err(`Menu ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'GetMenuIngestionJob',
      "Wait for and return the result of a menu ingestion job started by IngestMenuFrom*. LONG-POLLS: the call blocks server-side for up to ~25 seconds, returning the moment the job reaches a terminal state (ready / failed / applied). On 'ready', returns the proposed categories so you can summarize them for the user before calling ApplyMenuIngestionDraft. If still extracting when the wait elapses, call this tool again with the same jobId to continue waiting.",
      {
        type: 'object' as const,
        properties: {
          jobId: { type: 'string', description: 'ID returned by IngestMenuFromUrl / Pdf / Image.' },
        },
        required: ['jobId'],
      },
      async (args, ctx) => {
        const jobId = args.jobId as string;
        if (!jobId) return this.err('Missing jobId');
        try {
          const job = await this.menuIngestionService.getJob(ctx.organization.id, jobId, {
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
              categories: job.proposedCategories,
            });
          }
          return this.json({
            jobId: job.id,
            status: job.status,
            note: 'Still extracting after the server-side wait. Call GetMenuIngestionJob again with the same jobId to continue waiting.',
          });
        } catch (err) {
          return this.err(`GetMenuIngestionJob failed: ${(err as Error).message}`);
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
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        let window: { availableFrom: string | null; availableTo: string | null };
        try {
          window = validateAvailabilityWindow(
            args.available_from as string | null | undefined,
            args.available_to as string | null | undefined,
          );
        } catch (err) {
          return this.err((err as Error).message);
        }
        const category = await this.prisma.menuCategory.create({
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
        return this.ok(`Category "${category.name}" created (id: ${category.id})`);
      },
    );

    this.register(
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
            return this.err((err as Error).message);
          }
        }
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
        const rows = await this.prisma.menuItem.findMany({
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
        return this.json({ items, count: items.length, truncated });
      },
    );

    this.register(
      'GetMenuItem',
      "Get one menu item with full detail: description, image, tags, the categories it belongs to, and all its modifier groups + modifiers. Use after ListMenuItems when you need an item's modifiers or full fields.",
      {
        type: 'object' as const,
        properties: { item_id: { type: 'string', description: 'Menu item ID' } },
        required: ['item_id'],
      },
      async (args, ctx) => {
        const item = await this.prisma.menuItem.findFirst({
          where: { id: args.item_id as string, organizationId: ctx.organization.id },
          include: {
            categories: { include: { category: { select: { id: true, name: true } } } },
            modifierGroups: { include: { group: { include: { modifiers: { orderBy: { sortOrder: 'asc' } } } } } },
          },
        });
        if (!item) return this.err('Item not found');
        return this.json(item);
      },
    );

    this.register(
      'GetLoyaltyProgram',
      "Read this restaurant's loyalty program and its catalog of redeemable rewards. Use this BEFORE composing any loyalty tile, slide, or CTA so you advertise only what's real. Returns { isActive, earnMode, earnRatePointsPerDollar, earnPointsPerOrder, rewards: [{ id, name, pointCost, menuItemName, menuItemStatus }] }. If isActive is false (or there is no program), do NOT promote loyalty — tell the operator it's off and offer to help turn it on. Never invent a reward or point cost the catalog doesn't list.",
      { type: 'object' as const, properties: {} },
      async (_args, ctx) => {
        const program = await this.prisma.loyaltyProgram.findUnique({
          where: { organizationId: ctx.organization.id },
          select: {
            isActive: true,
            earnMode: true,
            earnRatePointsPerDollar: true,
            earnPointsPerOrder: true,
            rewards: {
              where: { isActive: true },
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
              select: {
                id: true,
                name: true,
                pointCost: true,
                menuItem: { select: { name: true, status: true } },
              },
            },
          },
        });
        if (!program) return this.json({ isActive: false, rewards: [] });
        return this.json({
          isActive: program.isActive,
          earnMode: program.earnMode,
          earnRatePointsPerDollar: program.earnRatePointsPerDollar,
          earnPointsPerOrder: program.earnPointsPerOrder,
          rewards: program.rewards.map((r) => ({
            id: r.id,
            name: r.name,
            pointCost: r.pointCost,
            menuItemName: r.menuItem?.name ?? null,
            menuItemStatus: r.menuItem?.status ?? null,
          })),
        });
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
        const tempId = this.menuChangeSetService.newTempId();
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'createItem',
          args,
          summary,
          tempId,
        });
        return this.json({ tempId, set });
      },
    );

    this.register(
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
        const item = await this.prisma.menuItem.findFirst({
          where: { id: args.item_id as string, organizationId: ctx.organization.id },
        });
        if (!item) return this.err('Item not found');
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'updateItem',
          args,
          summary: `Update "${item.name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const restaurant = await this.prisma.restaurant.findFirst({
          where: { id: args.restaurant_id as string, organizationId: ctx.organization.id },
        });
        if (!restaurant) return this.err('Restaurant not found');
        try {
          validateAvailabilityWindow(
            args.available_from as string | null | undefined,
            args.available_to as string | null | undefined,
          );
        } catch (err) {
          return this.err((err as Error).message);
        }
        const tempId = this.menuChangeSetService.newTempId();
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'createCategory',
          args,
          summary: `Add category "${args.name as string}"`,
          tempId,
        });
        return this.json({ tempId, set });
      },
    );

    this.register(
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
          const category = await this.prisma.menuCategory.findFirst({
            where: { id: categoryId, restaurant: { organizationId: ctx.organization.id } },
          });
          if (!category) return this.err('Category not found');
          name = category.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'updateCategory',
          args,
          summary: `Update category "${name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
          const category = await this.prisma.menuCategory.findFirst({
            where: { id: categoryId, restaurant: { organizationId: ctx.organization.id } },
          });
          if (!category) return this.err('Category not found');
          name = category.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'deleteCategory',
          args,
          summary: `Delete category "${name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const active = await this.menuChangeSetService.getActive(ctx.organization.id);
        const badCats = this.menuChangeSetService.unresolvedTempRefs(active, categoryIds, 'createCategory');
        if (badCats.length)
          return this.err(`Unknown staged category ref(s): ${badCats.join(', ')}. Stage the category first.`);
        let name = itemId;
        if (!itemId.startsWith('tmp_')) {
          const item = await this.prisma.menuItem.findFirst({
            where: { id: itemId, organizationId: ctx.organization.id },
          });
          if (!item) return this.err('Item not found');
          name = item.name;
        } else if (this.menuChangeSetService.unresolvedTempRefs(active, [itemId], 'createItem').length) {
          return this.err(`Unknown staged item ref: ${itemId}. Stage the item first.`);
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'assignItemToCategories',
          args,
          summary: `Assign "${name}" to ${categoryIds.length} categor${categoryIds.length === 1 ? 'y' : 'ies'}`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const active = await this.menuChangeSetService.getActive(ctx.organization.id);
        const itemIds = (args.item_ids as string[]) ?? [];
        const badItems = this.menuChangeSetService.unresolvedTempRefs(active, itemIds, 'createItem');
        if (badItems.length)
          return this.err(`Unknown staged item ref(s): ${badItems.join(', ')}. Stage the item first.`);
        const tempId = this.menuChangeSetService.newTempId();
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'createModifierGroup',
          args,
          summary: `Add modifier group "${args.name as string}"`,
          tempId,
        });
        return this.json({ tempId, set });
      },
    );

    this.register(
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
          const group = await this.prisma.modifierGroup.findFirst({
            where: { id: groupId, organizationId: ctx.organization.id },
          });
          if (!group) return this.err('Modifier group not found');
          name = group.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'updateModifierGroup',
          args,
          summary: `Update modifier group "${name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
          const group = await this.prisma.modifierGroup.findFirst({
            where: { id: groupId, organizationId: ctx.organization.id },
          });
          if (!group) return this.err('Modifier group not found');
          name = group.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'deleteModifierGroup',
          args,
          summary: `Delete modifier group "${name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
          const active = await this.menuChangeSetService.getActive(ctx.organization.id);
          const bad = this.menuChangeSetService.unresolvedTempRefs(active, [groupId], 'createModifierGroup');
          if (bad.length)
            return this.err(`Unknown staged modifier group ref: ${bad.join(', ')}. Stage the group first.`);
        } else {
          const group = await this.prisma.modifierGroup.findFirst({
            where: { id: groupId, organizationId: ctx.organization.id },
          });
          if (!group) return this.err('Modifier group not found');
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'addModifier',
          args,
          summary: `Add modifier "${args.name as string}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const modifier = await this.prisma.modifier.findFirst({
          where: { id: args.modifier_id as string, group: { organizationId: ctx.organization.id } },
        });
        if (!modifier) return this.err('Modifier not found');
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'updateModifier',
          args,
          summary: `Update modifier "${modifier.name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const modifier = await this.prisma.modifier.findFirst({
          where: { id: args.modifier_id as string, group: { organizationId: ctx.organization.id } },
        });
        if (!modifier) return this.err('Modifier not found');
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'removeModifier',
          args,
          summary: `Remove modifier "${modifier.name}"`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const active = await this.menuChangeSetService.getActive(ctx.organization.id);
        if (groupId.startsWith('tmp_')) {
          const bad = this.menuChangeSetService.unresolvedTempRefs(active, [groupId], 'createModifierGroup');
          if (bad.length)
            return this.err(`Unknown staged modifier group ref: ${bad.join(', ')}. Stage the group first.`);
        }
        const badItems = this.menuChangeSetService.unresolvedTempRefs(
          active,
          itemIds.filter((id) => id.startsWith('tmp_')),
          'createItem',
        );
        if (badItems.length)
          return this.err(`Unknown staged item ref(s): ${badItems.join(', ')}. Stage the item first.`);
        let groupName = groupId;
        if (!groupId.startsWith('tmp_')) {
          const group = await this.prisma.modifierGroup.findFirst({
            where: { id: groupId, organizationId: ctx.organization.id },
          });
          if (!group) return this.err('Modifier group not found');
          groupName = group.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'attachModifierGroupToItems',
          args,
          summary: `Attach "${groupName}" <-> ${itemIds.length} item${itemIds.length === 1 ? '' : 's'}`,
        });
        return this.json(set);
      },
    );

    this.register(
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
        const active = await this.menuChangeSetService.getActive(ctx.organization.id);
        if (groupId.startsWith('tmp_')) {
          const bad = this.menuChangeSetService.unresolvedTempRefs(active, [groupId], 'createModifierGroup');
          if (bad.length)
            return this.err(`Unknown staged modifier group ref: ${bad.join(', ')}. Stage the group first.`);
        }
        const badItems = this.menuChangeSetService.unresolvedTempRefs(
          active,
          itemIds.filter((id) => id.startsWith('tmp_')),
          'createItem',
        );
        if (badItems.length)
          return this.err(`Unknown staged item ref(s): ${badItems.join(', ')}. Stage the item first.`);
        let groupName = groupId;
        if (!groupId.startsWith('tmp_')) {
          const group = await this.prisma.modifierGroup.findFirst({
            where: { id: groupId, organizationId: ctx.organization.id },
          });
          if (!group) return this.err('Modifier group not found');
          groupName = group.name;
        }
        const set = await this.menuChangeSetService.appendOp(ctx.organization.id, {
          type: 'detachModifierGroupFromItems',
          args,
          summary: `Detach "${groupName}" <-> ${itemIds.length} item${itemIds.length === 1 ? '' : 's'}`,
        });
        return this.json(set);
      },
    );

    this.register(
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
      'List modifier groups (summary: name, selection rules, modifier count). Call GetModifierGroup(modifier_group_id) for the full modifier list.',
      {
        type: 'object' as const,
        properties: {
          limit: { type: 'number', description: 'Max groups to return (default 200)' },
        },
      },
      async (args, ctx) => {
        const take = Number(args.limit) || 200;
        const rows = await this.prisma.modifierGroup.findMany({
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
        return this.json({ groups, count: groups.length, truncated });
      },
    );

    this.register(
      'GetModifierGroup',
      'Get one modifier group with all its modifiers (name, price, default/availability).',
      {
        type: 'object' as const,
        properties: { modifier_group_id: { type: 'string', description: 'Modifier group ID' } },
        required: ['modifier_group_id'],
      },
      async (args, ctx) => {
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.modifier_group_id as string, organizationId: ctx.organization.id },
          include: { modifiers: { orderBy: { sortOrder: 'asc' } } },
        });
        if (!group) return this.err('Modifier group not found');
        return this.json(group);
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
        const modifiers =
          (args.modifiers as Array<{ name: string; price_in_cents?: number; is_default?: boolean }>) ?? [];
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
        return this.ok(
          `Modifier group "${group.name}" attached to ${attached} new items (${itemIds.length - attached} already had it)`,
        );
      },
    );

    this.register(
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
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.group_id as string, organizationId: ctx.organization.id },
        });
        if (!group) return this.err('Modifier group not found');
        const itemIds = args.item_ids as string[];
        const { count } = await this.prisma.menuItemModifierGroup.deleteMany({
          where: { groupId: group.id, itemId: { in: itemIds } },
        });
        return this.ok(`Modifier group "${group.name}" detached from ${count} items`);
      },
    );

    this.register(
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
        const group = await this.prisma.modifierGroup.findFirst({
          where: { id: args.group_id as string, organizationId: ctx.organization.id },
          include: { _count: { select: { items: true, modifiers: true } } },
        });
        if (!group) return this.err('Modifier group not found');
        await this.prisma.modifierGroup.delete({ where: { id: group.id } });
        return this.ok(
          `Modifier group "${group.name}" deleted (${group._count.modifiers} modifiers, was attached to ${group._count.items} items)`,
        );
      },
    );

    this.register(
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
        const modifier = await this.prisma.modifier.findFirst({
          where: { id: args.modifier_id as string, group: { organizationId: ctx.organization.id } },
          include: { group: { select: { name: true } } },
        });
        if (!modifier) return this.err('Modifier not found');
        await this.prisma.modifier.delete({ where: { id: modifier.id } });
        return this.ok(`Modifier "${modifier.name}" removed from "${modifier.group.name}"`);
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
            description:
              'For FIXED_OFFSET: amount restaurant absorbs. For FREE_OVER_THRESHOLD: subtotal threshold for free delivery.',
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
        if (args.delivery_offset_amount_in_cents !== undefined)
          data.deliveryOffsetAmountInCents = args.delivery_offset_amount_in_cents;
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
                day: {
                  type: 'string',
                  enum: ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'],
                },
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
          day: string;
          open_time: string;
          close_time: string;
          is_delivery?: boolean;
          is_pickup?: boolean;
          is_dine_in?: boolean;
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
        // Return the effective working state — draft on top of published —
        // so successive agent edits compound instead of stomping over each
        // other. The operator publishes when they're ready.
        const storefront = await this.storefrontsService.getEffectiveStorefront(ctx.organization.id);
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
          subdomain: {
            type: 'string',
            description: 'URL-friendly subdomain (e.g., "joes-burgers" → joes-burgers.courier.ca)',
          },
          custom_domain: { type: 'string', description: 'Custom domain (e.g., "order.joesburgers.ca")' },
          theme: {
            type: 'object',
            description: 'Global theme settings applied across all sections.',
            properties: {
              primaryColor: {
                type: 'string',
                description: 'Main brand color (hex). Used for headings, buttons, accents.',
              },
              secondaryColor: { type: 'string', description: 'Secondary brand color (hex).' },
              backgroundColor: { type: 'string', description: 'Page background color (hex).' },
              textColor: { type: 'string', description: 'Body text color (hex).' },
              accentColor: { type: 'string', description: 'Accent color for highlights, badges, CTAs (hex).' },
              headingFont: {
                type: 'string',
                description: 'Google Fonts name for headings (e.g., "Playfair Display").',
              },
              bodyFont: { type: 'string', description: 'Google Fonts name for body text (e.g., "Inter").' },
              heroImageUrl: { type: 'string', description: 'URL for the hero background image.' },
              borderRadius: {
                type: 'string',
                enum: ['none', 'sm', 'md', 'lg', 'full'],
                description: 'Border radius style for cards and buttons.',
              },
              spacing: {
                type: 'string',
                enum: ['compact', 'normal', 'spacious'],
                description: 'Overall spacing density.',
              },
              headingStyle: {
                type: 'string',
                enum: ['editorial', 'modern', 'friendly', 'classic', 'heavy'],
                description:
                  'Typography voice preset applied to ALL headings/subheadings/body across every section. Bundles size, weight, case, and tracking. "editorial" = display-scale uppercase headings, dramatic (best for storytelling/heritage restaurants). "modern" = semibold tight tracking, sleek (best for contemporary/upscale). "friendly" = bold rounded (default; best for casual/family). "classic" = lighter weight, wide tracking, italic accents (best for fine dining). "heavy" = maximum-weight (font-black) oversized headings, regular case (best for loud/playful brands that want chunky, high-impact branding — pairs well with Nunito, Archivo Black, Sora). This is a brand-level choice — pick once based on the restaurant\'s identity.',
              },
            },
          },
          sections: {
            type: 'array',
            description:
              'Page sections in display order. Must include exactly one section with type "menu". Each section has a type, unique id, and props object.',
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
                    'full_bleed_banner',
                    'image_grid',
                    'carousel',
                  ],
                  description: 'Section type.',
                },
                props: {
                  type: 'object',
                  description:
                    'Section-specific configuration. See the storefront prompt for the full prop schema per section type (hero, about, featured, menu, cta, gallery, hours, footer, testimonials, faq, reservation, split_hero, full_bleed_banner, image_grid, carousel).',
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
        // Settings (subdomain, customDomain, isLive) bypass the draft and go
        // straight to published — they're configuration, not content. Content
        // fields (theme, sections, seo, favicon) go through the draft so the
        // operator can review before customers see them.
        const settings: Record<string, unknown> = {};
        if (args.subdomain !== undefined) settings.subdomain = args.subdomain;
        if (args.custom_domain !== undefined) settings.customDomain = args.custom_domain;
        if (args.is_live !== undefined) settings.isLive = args.is_live;

        const patch: StorefrontContentPatch = {};
        if (args.theme !== undefined) patch.theme = args.theme;
        if (args.sections !== undefined) patch.sections = args.sections;
        if (args.seo_title !== undefined) patch.seoTitle = args.seo_title;
        if (args.seo_description !== undefined) patch.seoDescription = args.seo_description;
        if (args.favicon_url !== undefined) patch.faviconUrl = args.favicon_url;

        let storefront =
          Object.keys(patch).length > 0
            ? await this.storefrontsService.applyDraftPatch(ctx.organization.id, patch)
            : await this.prisma.storefront.findUnique({ where: { organizationId: ctx.organization.id } });

        if (Object.keys(settings).length > 0) {
          storefront = await this.prisma.storefront.upsert({
            where: { organizationId: ctx.organization.id },
            create: {
              organizationId: ctx.organization.id,
              subdomain: (args.subdomain as string) ?? ctx.organization.id,
              ...settings,
            },
            update: settings,
          });
        }

        const draftPending = Boolean(storefront?.draft);
        return this.ok(
          `Storefront updated (subdomain: ${storefront?.subdomain}, live: ${storefront?.isLive}, sections: ${Array.isArray(args.sections) ? args.sections.length : 'unchanged'})${draftPending ? '. Saved as draft — operator must click Publish to make changes visible to customers.' : ''}`,
        );
      },
    );

    this.register(
      'UpdateStorefrontHeader',
      "Set the storefront's sticky header chrome — logo + anchor navigation that floats above the scroll. Header is SEPARATE from the sections array: it persists while customers scroll, so they can jump to the menu without scrolling. Use the IMAGE asset library (ListStorefrontAssets) to pick a logo. Each nav item's `anchor` should match a `section.id` from GetStorefront.",
      {
        type: 'object' as const,
        properties: {
          logoUrl: {
            type: 'string',
            description: 'Direct URL of the logo image. Prefer an IMAGE asset URL from the library.',
          },
          logoAssetId: {
            type: 'string',
            description:
              'Optional: ID of a StorefrontAsset (kind=IMAGE) to use as logo. The renderer resolves it to a URL.',
          },
          navItems: {
            type: 'array',
            description: 'Ordered list of header nav items. Each anchor must match an existing section id.',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string' },
                anchor: {
                  type: 'string',
                  description: 'A section.id from the storefront (the public page uses this as an in-page anchor).',
                },
              },
              required: ['label', 'anchor'],
            },
          },
          sticky: { type: 'boolean', description: 'Whether the header stays pinned while scrolling. Default true.' },
          layout: {
            type: 'string',
            enum: ['split', 'spread'],
            description:
              'How nav items sit relative to the logo. "split" (default): logo left, nav grouped on the right. "spread": nav items spaced evenly across the width after the logo, so there is no empty gap in the middle.',
          },
        },
      },
      async (args, ctx) => {
        // Read working state (draft on top of published) so successive header
        // edits compound, then write the result back into the draft.
        const effective = await this.storefrontsService.getEffectiveStorefront(ctx.organization.id);
        const currentHeader = (effective?.header as Record<string, unknown>) ?? {};
        const merged: Record<string, unknown> = { ...currentHeader };
        if (args.logoUrl !== undefined) merged.logoUrl = args.logoUrl;
        if (args.logoAssetId !== undefined) merged.logoAssetId = args.logoAssetId;
        if (args.navItems !== undefined) merged.navItems = args.navItems;
        if (args.sticky !== undefined) merged.sticky = args.sticky;
        if (args.layout !== undefined) merged.layout = args.layout;
        await this.storefrontsService.applyDraftPatch(ctx.organization.id, { header: merged });
        const navCount = Array.isArray(merged.navItems) ? (merged.navItems as unknown[]).length : 0;
        return this.ok(
          `Header updated (${navCount} nav items, logo: ${merged.logoUrl ? 'set' : 'none'}). Saved as draft — operator must click Publish to make changes visible.`,
        );
      },
    );

    this.register(
      'UpdateStorefrontFooter',
      "Set the storefront's footer chrome — copyright text, social links, etc. Footer is SEPARATE from the sections array. Use the TEXT asset library (ListStorefrontAssets) to pull copyright/address text from the ingested site.",
      {
        type: 'object' as const,
        properties: {
          text: { type: 'string', description: 'Copyright or footer body text.' },
          socialLinks: {
            type: 'array',
            description: 'Social media links to display in the footer.',
            items: {
              type: 'object',
              properties: {
                platform: { type: 'string', description: 'e.g. "instagram", "facebook", "tiktok".' },
                url: { type: 'string' },
              },
              required: ['platform', 'url'],
            },
          },
          showPoweredBy: { type: 'boolean', description: 'Whether to render the "Powered by Courier" attribution.' },
        },
      },
      async (args, ctx) => {
        const effective = await this.storefrontsService.getEffectiveStorefront(ctx.organization.id);
        const currentFooter = (effective?.footer as Record<string, unknown>) ?? {};
        const merged: Record<string, unknown> = { ...currentFooter };
        if (args.text !== undefined) merged.text = args.text;
        if (args.socialLinks !== undefined) merged.socialLinks = args.socialLinks;
        if (args.showPoweredBy !== undefined) merged.showPoweredBy = args.showPoweredBy;
        await this.storefrontsService.applyDraftPatch(ctx.organization.id, { footer: merged });
        return this.ok('Footer updated. Saved as draft — operator must click Publish to make changes visible.');
      },
    );

    this.register(
      'ConnectCustomDomain',
      'Connect a custom domain (e.g. order.theirbiz.com) to this storefront via Cloudflare for SaaS. Registers the hostname with Cloudflare, persists the registration, and returns CNAME instructions the restaurant must set at their DNS provider. SSL is provisioned automatically once DNS resolves (usually 5-15 min). Use when a restaurant says they want to use their own domain.',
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
      "Crawl a restaurant's existing website and extract reusable assets into this org's asset library: images, theme tokens (colors, fonts), and text snippets. Does NOT build or modify the storefront — the developer composes the storefront in the dashboard by picking from the library. Returns a jobId; call GetIngestionJob once to wait for completion (it long-polls ~25s). Total runtime 30-90 seconds. Menu items are NOT extracted here (the menu agent handles that). Use this when a user wants to onboard from an existing site.",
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
            note: 'Call GetIngestionJob with this jobId. Assets land in the asset library on completion; tell the user to open the storefront builder to compose the page.',
          });
        } catch (err) {
          return this.err(`Ingestion failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'GetIngestionJob',
      "Wait for and return the result of a storefront ingestion job started by IngestSiteFromUrl. By default this LONG-POLLS: the call blocks server-side for up to ~25 seconds, returning the moment the job reaches a terminal state (ready / failed / applied). On 'ready', assets are already persisted to the org's StorefrontAsset library — query with ListStorefrontAssets. Sections are NOT proposed; composition is the developer's job. For a typical ingestion you only need to call this once or twice total.",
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
            const counts = await this.prisma.storefrontAsset.groupBy({
              by: ['kind'],
              where: { organizationId: ctx.organization.id, ingestionJobId: jobId },
              _count: { _all: true },
            });
            const summary: Record<string, number> = { IMAGE: 0, COLOR: 0, FONT: 0, TEXT: 0 };
            for (const c of counts) summary[c.kind] = c._count._all;
            return this.json({
              jobId: job.id,
              status: job.status,
              theme: job.proposedTheme,
              assets: summary,
              note: 'Assets are now in the StorefrontAsset library. The developer composes the storefront in the dashboard UI; you do NOT need to call ApplyIngestedDraft or UpdateStorefront here.',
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
      "DEPRECATED for URL-onboarding. Assets from IngestSiteFromUrl are persisted to the asset library on completion — no apply step is needed; the developer composes the storefront from the library in the dashboard. This tool now just marks the job 'applied' for record-keeping. Do NOT call this when onboarding from a URL.",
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
          await this.ingestionService.apply(ctx.organization.id, jobId);
          return this.ok(
            'Job marked applied. Assets are in the library; the developer composes the storefront in the dashboard.',
          );
        } catch (err) {
          return this.err(`Apply failed: ${(err as Error).message}`);
        }
      },
    );

    this.register(
      'ListStorefrontAssets',
      "List assets in this org's storefront asset library (images, theme colors/fonts, text snippets). Use this BEFORE inventing image URLs, copy, or theme values when adding or editing a storefront section — prefer real assets from the library over generation. Filterable by kind. Returns up to 200 assets per call by default.",
      {
        type: 'object' as const,
        properties: {
          kind: {
            type: 'string',
            enum: ['IMAGE', 'COLOR', 'FONT', 'TEXT'],
            description: 'Optional: filter to one asset kind.',
          },
          includeHidden: {
            type: 'boolean',
            description: 'Optional: include hidden/soft-deleted assets. Default false.',
          },
          limit: { type: 'number', description: 'Optional: max results, default 200.' },
        },
      },
      async (args, ctx) => {
        const kind = args.kind as 'IMAGE' | 'COLOR' | 'FONT' | 'TEXT' | undefined;
        const includeHidden = Boolean(args.includeHidden);
        const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 500);
        const assets = await this.prisma.storefrontAsset.findMany({
          where: {
            organizationId: ctx.organization.id,
            ...(kind ? { kind } : {}),
            ...(includeHidden ? {} : { hidden: false }),
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        });
        return this.json({ count: assets.length, assets });
      },
    );

    this.register(
      'GetStorefrontAsset',
      'Fetch a single storefront asset by ID. Returns the full payload (image URL, color hex, font family, or text content depending on kind).',
      {
        type: 'object' as const,
        properties: {
          assetId: { type: 'string', description: 'StorefrontAsset row ID.' },
        },
        required: ['assetId'],
      },
      async (args, ctx) => {
        const assetId = args.assetId as string;
        if (!assetId) return this.err('Missing assetId');
        const asset = await this.prisma.storefrontAsset.findUnique({ where: { id: assetId } });
        if (!asset || asset.organizationId !== ctx.organization.id) {
          return this.err('Asset not found');
        }
        return this.json(asset);
      },
    );

    this.register(
      'UploadImageFromUrl',
      'Download an image from a public URL and re-host it on our CDN. Returns { url, width, height } — pass all three into the storefront section props (e.g. gallery/image_grid images[].url/width/height) so the renderer can lay images out by their natural aspect ratio without cropping. Use this for any image the user pastes a URL for so the storefront does not depend on third-party CDNs.',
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
          const { url, width, height } = await this.uploadsService.uploadFromUrl(ctx.organization.id, sourceUrl);
          return this.json({ url, width, height });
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
            description:
              'PERCENTAGE = % off subtotal. FIXED_AMOUNT = flat dollars off (in cents). BOGO = buy-X-get-Y; pair with free_item.',
          },
          discount_value: {
            type: 'number',
            description:
              'For PERCENTAGE: integer 1-100 (20 = 20% off). For FIXED_AMOUNT: cents (1000 = $10.00). For BOGO: integer 1-100 (% off the free item; use 100 for "free").',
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
            description:
              'How many times a single customer may redeem. Omit for unlimited per customer. Set only when the operator explicitly says so (e.g. "one per customer", "first-time only"). For audience gating use customer_eligibility instead.',
          },
          item_restrictions: {
            type: 'object',
            description:
              'Restricts which items the discount applies to. Omit for whole-order discounts. menuItemIds and categoryIds must be valid IDs from this org.',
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
          customer_eligibility: {
            type: 'object',
            description:
              'Gates WHO can redeem. Use for "members only", "new customer", "for our regulars", "loyalty members 100+ points". Omit when there is no audience gating. Checked at checkout when the customer is identified. All sub-fields are AND-ed.',
            properties: {
              require_member: {
                type: 'boolean',
                description: 'Customer must have prior order history (totalOrders >= 1). Use for "members only".',
              },
              first_order_only: {
                type: 'boolean',
                description: 'Only redeemable on the customer\'s first order. Use for "new customer", "welcome".',
              },
              min_lifetime_orders: {
                type: 'number',
                description: 'Customer must have placed at least N prior orders. Integer >= 1.',
              },
              min_loyalty_points: {
                type: 'number',
                description: 'Customer must have at least N loyalty points. Integer >= 1.',
              },
            },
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
          customerEligibility: this.parseCustomerEligibility(args.customer_eligibility),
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
          customer_eligibility: {
            type: 'object',
            description:
              'Replaces the existing eligibility gating. Pass null/empty to clear. Same shape as CreateCouponDraft.customer_eligibility.',
            properties: {
              require_member: { type: 'boolean' },
              first_order_only: { type: 'boolean' },
              min_lifetime_orders: { type: 'number' },
              min_loyalty_points: { type: 'number' },
            },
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

        const newRestrictions =
          args.item_restrictions !== undefined
            ? this.parseItemRestrictions(args.item_restrictions)
            : (existing.itemRestrictions as { menuItemIds?: string[]; categoryIds?: string[] } | null);
        const newFreeItem =
          args.free_item !== undefined
            ? this.parseFreeItem(args.free_item)
            : (existing.freeItem as { menuItemId: string; quantity: number } | null);
        const newEligibility =
          args.customer_eligibility !== undefined
            ? this.parseCustomerEligibility(args.customer_eligibility)
            : (existing.customerEligibility as {
                requireMember?: boolean;
                firstOrderOnly?: boolean;
                minLifetimeOrders?: number;
                minLoyaltyPoints?: number;
              } | null);

        const draft = await this.couponsService.createDraft(ctx.organization.id, {
          updateOfCouponId: existing.id,
          code: (args.code as string | undefined) ?? existing.code,
          description: (args.description as string | undefined) ?? existing.description ?? undefined,
          discountType: (args.discount_type as 'PERCENTAGE' | 'FIXED_AMOUNT' | 'BOGO') ?? existing.discountType,
          discountValue: args.discount_value != null ? Number(args.discount_value) : existing.discountValue,
          minOrderInCents: args.min_order_in_cents != null ? Number(args.min_order_in_cents) : existing.minOrderInCents,
          maxUsages: args.max_usages != null ? Number(args.max_usages) : existing.maxUsages,
          perCustomerLimit:
            args.per_customer_limit != null ? Number(args.per_customer_limit) : existing.perCustomerLimit,
          itemRestrictions: newRestrictions,
          freeItem: newFreeItem,
          customerEligibility: newEligibility,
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
      'List orders (summary rows, newest first). Call GetOrder(order_id) for full line items + modifiers. The result has a truncated flag — raise the limit or filter if true.',
      {
        type: 'object' as const,
        properties: {
          restaurant_id: { type: 'string', description: 'Restaurant ID' },
          status: { type: 'string', description: 'Filter by order status (optional)' },
          limit: { type: 'number', description: 'Max orders to return (default 50)' },
        },
        required: ['restaurant_id'],
      },
      async (args, ctx) => {
        await this.verifyRestaurant(args.restaurant_id as string, ctx.organization.id);
        const where: Record<string, unknown> = { restaurantId: args.restaurant_id };
        if (args.status) where.status = args.status;
        const take = Number(args.limit) || 50;
        const rows = await this.prisma.order.findMany({
          where,
          select: {
            id: true,
            orderNumber: true,
            status: true,
            type: true,
            totalInCents: true,
            customerName: true,
            createdAt: true,
            _count: { select: { items: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: take + 1,
        });
        const truncated = rows.length > take;
        const orders = (truncated ? rows.slice(0, take) : rows).map((o) => ({
          id: o.id,
          orderNumber: o.orderNumber,
          status: o.status,
          type: o.type,
          totalInCents: o.totalInCents,
          customerName: o.customerName,
          createdAt: o.createdAt,
          itemCount: o._count.items,
        }));
        return this.json({ orders, count: orders.length, truncated });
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
        required: [
          'restaurant_id',
          'delivery_address',
          'delivery_lat',
          'delivery_lng',
          'subtotal_in_cents',
          'dropoff_phone',
        ],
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
