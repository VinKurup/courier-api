import { Injectable, Logger, OnModuleInit, HttpException } from '@nestjs/common';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PrismaService } from 'src/prisma/prisma.service';
import { FeedbackService } from '../feedback/feedback.service';
import { DispatchService } from '../dispatch/dispatch.service';
import { UploadsService } from '../uploads/uploads.service';
import { IngestionService } from '../storefronts/ingestion/ingestion.service';
import { CustomDomainService } from '../storefronts/custom-domain.service';
import { StorefrontsService } from '../storefronts/storefronts.service';
import { CouponsService } from '../coupons/coupons.service';
import { MenuIngestionService } from '../menu-ingestion/menu-ingestion.service';
import { MenuChangeSetService } from '../menu/menu-change-set.service';
import type { McpRequestContext, McpToolKit, ToolHandler } from './tools/tool-kit';
import { registerMenuIngestionTools } from './tools/menu-ingestion.tools';
import { registerMenuTools } from './tools/menu.tools';
import { assertMenuEditable, onlyPhotoOrDescription } from '../menu/menu-lock';
import { registerMenuStagingTools } from './tools/menu-staging.tools';
import { registerRestaurantTools } from './tools/restaurant.tools';
import { registerStorefrontTools } from './tools/storefront.tools';
import { registerPromoTools } from './tools/promos.tools';
import { registerOrderTools } from './tools/orders.tools';
import { registerFeedbackTools } from './tools/feedback.tools';

export type { McpRequestContext } from './tools/tool-kit';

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

  /** Verify a restaurant belongs to the org. Returns restaurant or throws. */
  private async verifyRestaurant(restaurantId: string, orgId: string) {
    const restaurant = await this.prisma.restaurant.findFirst({
      where: { id: restaurantId, organizationId: orgId },
    });
    if (!restaurant) throw new Error('Restaurant not found');
    return restaurant;
  }

  private registerTools(): void {
    const kit: McpToolKit = {
      register: (name, description, inputSchema, handler) => this.register(name, description, inputSchema, handler),
      verifyRestaurant: (restaurantId, orgId) => this.verifyRestaurant(restaurantId, orgId),
      prisma: this.prisma,
      feedbackService: this.feedbackService,
      dispatchService: this.dispatchService,
      uploadsService: this.uploadsService,
      ingestionService: this.ingestionService,
      customDomainService: this.customDomainService,
      storefrontsService: this.storefrontsService,
      couponsService: this.couponsService,
      menuIngestionService: this.menuIngestionService,
      menuChangeSetService: this.menuChangeSetService,
    };
    // Tools that change the menu are refused when it comes from a POS.
    const menuKit: McpToolKit = {
      ...kit,
      register: (name, description, inputSchema, handler) =>
        kit.register(name, description, inputSchema, async (args, ctx) => {
          const allowed = /^(List|Get)/.test(name) || (/^(Stage)?Update/.test(name) && onlyPhotoOrDescription(args));
          if (!allowed) await assertMenuEditable(this.prisma, ctx.organization.id);
          return handler(args, ctx);
        }),
    };
    registerMenuIngestionTools(menuKit);
    registerMenuTools(menuKit);
    registerMenuStagingTools(menuKit);
    registerRestaurantTools(kit);
    registerStorefrontTools(kit);
    registerPromoTools(kit);
    registerOrderTools(kit);
    registerFeedbackTools(kit);
  }
}
