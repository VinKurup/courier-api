import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Organization, Restaurant } from 'src/generated/prisma/client';
import type { PrismaService } from 'src/prisma/prisma.service';
import type { FeedbackService } from '../../feedback/feedback.service';
import type { DispatchService } from '../../dispatch/dispatch.service';
import type { UploadsService } from '../../uploads/uploads.service';
import type { IngestionService } from '../../storefronts/ingestion/ingestion.service';
import type { CustomDomainService } from '../../storefronts/custom-domain.service';
import type { StorefrontsService } from '../../storefronts/storefronts.service';
import type { CouponsService } from '../../coupons/coupons.service';
import type { MenuIngestionService } from '../../menu-ingestion/menu-ingestion.service';
import type { MenuChangeSetService } from '../../menu/menu-change-set.service';

export interface McpRequestContext {
  organization: Organization;
  userId?: string;
  sessionId?: string;
  lastUserMessage?: string;
}

export type ToolHandler = (args: Record<string, unknown>, ctx: McpRequestContext) => Promise<CallToolResult>;

/** What each tools/*.tools.ts file gets from McpService to register its tools. */
export interface McpToolKit {
  register(name: string, description: string, inputSchema: Tool['inputSchema'], handler: ToolHandler): void;
  /** Verify a restaurant belongs to the org. Returns restaurant or throws. */
  verifyRestaurant(restaurantId: string, orgId: string): Promise<Restaurant>;
  prisma: PrismaService;
  feedbackService: FeedbackService;
  dispatchService: DispatchService;
  uploadsService: UploadsService;
  ingestionService: IngestionService;
  customDomainService: CustomDomainService;
  storefrontsService: StorefrontsService;
  couponsService: CouponsService;
  menuIngestionService: MenuIngestionService;
  menuChangeSetService: MenuChangeSetService;
}

export function json(data: unknown): CallToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}

export function ok(message: string): CallToolResult {
  return { content: [{ type: 'text' as const, text: message }] };
}

export function err(message: string): CallToolResult {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}
