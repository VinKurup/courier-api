import { Injectable, NotFoundException } from '@nestjs/common';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrismaService } from '../prisma/prisma.service';
import { McpService, type McpRequestContext } from '../mcp/mcp.service';
import type { Organization, ChatMessage as PrismaChatMessage } from 'src/generated/prisma/client';
import { buildStorefrontSystemPrompt, STOREFRONT_AGENT_TOOLS } from './prompts/storefront.prompt';
import { buildPromoSystemPrompt, PROMO_AGENT_TOOLS } from './prompts/promo.prompt';

/** Cheap, fast model for the promo agent — schema-translation work doesn't need a frontier model. */
const PROMO_AGENT_MODEL = 'moonshotai/kimi-k2';

// ============ Types ============

/** Events yielded by the agent chat generator. session/done are controller-only (not yielded here). */
export type AgentEvent =
  | { event: 'text'; data: { content: string } }
  | { event: 'tool_call'; data: { id: string; name: string; args: unknown } }
  | {
      event: 'tool_result';
      data: {
        id: string;
        name: string;
        result: unknown;
        isError: boolean;
        durationMs: number;
      };
    }
  | { event: 'error'; data: { message: string } }
  | {
      event: 'metrics';
      data: {
        iteration: number;
        promptTokens: number;
        completionTokens: number;
        cost: number;
        llmDurationMs: number;
      };
    };

interface ORUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost?: number;
}

import { ToolCallMeta } from './entities/chat-message.entity';

/** OpenRouter message format */
interface ORMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | null;
  tool_calls?: ORToolCall[];
  tool_call_id?: string;
}

interface ORToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface ORTool {
  type: 'function';
  function: { name: string; description: string; parameters: unknown };
}

// ============ Service ============

@Injectable()
export class AgentService {
  private static readonly CONTEXT_LIMIT = 20;
  private static readonly MAX_ITERATIONS = 25;

  constructor(
    private readonly prisma: PrismaService,
    private readonly mcpService: McpService,
  ) {}

  // ============ Tool-Calling Agent Loop ============

  async *chat(
    message: string,
    model: string,
    organization: Organization,
    contextMessages: ORMessage[],
    opts?: {
      userId?: string;
      sessionId?: string;
      context?: string;
      agentType?: 'default' | 'storefront' | 'promo';
      abortSignal?: AbortSignal;
    },
  ): AsyncGenerator<AgentEvent> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      yield {
        event: 'error',
        data: { message: 'OPENROUTER_API_KEY is not configured' },
      };
      return;
    }

    // 1. Set up in-memory MCP client
    const ctx: McpRequestContext = {
      organization,
      userId: opts?.userId,
      sessionId: opts?.sessionId,
      lastUserMessage: message,
    };
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = this.mcpService.createServer(ctx);
    const client = new Client({ name: 'runyourtable-agent', version: '1.0.0' }, { capabilities: {} });

    try {
      await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

      // 2. Get tool definitions from MCP and convert to OpenRouter format
      const { tools: mcpTools } = await client.listTools();
      const isStorefront = opts?.agentType === 'storefront';
      const isPromo = opts?.agentType === 'promo';
      // Promo agent runs on a cheaper, faster model — schema translation
      // doesn't need a frontier model and we don't want to bill operators
      // Sonnet rates for "make a 20% off coupon."
      const effectiveModel = isPromo ? PROMO_AGENT_MODEL : model;
      // ordering_only mode: the restaurant uses their own marketing site and
      // only wants RYT for the checkout surface. Hide UpdateStorefront so the
      // agent doesn't try to redesign a page they don't intend to use.
      let storefrontTools = STOREFRONT_AGENT_TOOLS;
      let orderingOnlyNotice: string | null = null;
      if (isStorefront) {
        const sf = await this.prisma.storefront.findUnique({
          where: { organizationId: organization.id },
          select: { storefrontMode: true },
        });
        if (sf?.storefrontMode === 'ordering_only') {
          storefrontTools = new Set(STOREFRONT_AGENT_TOOLS);
          storefrontTools.delete('UpdateStorefront');
          orderingOnlyNotice =
            "[STOREFRONT MODE: ordering_only] This restaurant uses their own marketing website and only uses us for online ordering. The UpdateStorefront tool is INTENTIONALLY HIDDEN from your tool set right now. If the user asks for ANY change to sections, theme, hero, or other design — REFUSE upfront before calling any tools. Tell them their storefront is in ordering-only mode (their existing site handles design) and that they can switch to 'full' mode in their dashboard if they want a marketing page on us. Do NOT offer to add/edit/move sections.";
        }
      }
      const filteredTools = isStorefront
        ? mcpTools.filter((t) => storefrontTools.has(t.name))
        : isPromo
          ? mcpTools.filter((t) => PROMO_AGENT_TOOLS.has(t.name))
          : mcpTools;
      const orTools: ORTool[] = filteredTools.map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description ?? '',
          parameters: tool.inputSchema,
        },
      }));

      // 3. Load org brand context
      const brandContext = this.buildBrandContext(organization);

      // 5. Build messages
      const systemPrompt = isStorefront
        ? buildStorefrontSystemPrompt()
        : isPromo
          ? buildPromoSystemPrompt()
          : this.buildSystemPrompt();
      const messages: ORMessage[] = [
        { role: 'system', content: systemPrompt },
        ...contextMessages,
        ...(brandContext ? [{ role: 'system' as const, content: brandContext }] : []),
        ...(orderingOnlyNotice ? [{ role: 'system' as const, content: orderingOnlyNotice }] : []),
        ...(opts?.context ? [{ role: 'system' as const, content: `[User context] ${opts.context}` }] : []),
        { role: 'user', content: message },
      ];

      // 5. Agent loop — streaming text, buffered tool calls
      let priorIterationHadText = false;
      for (let i = 0; i < AgentService.MAX_ITERATIONS; i++) {
        if (opts?.abortSignal?.aborted) break;
        let iterationContent = '';
        let iterationToolCalls: ORToolCall[] = [];
        let iterationUsage: ORUsage | null = null;
        let firstTextInIteration = true;

        // Stream from OpenRouter — text deltas yield immediately, tool args buffered
        const llmStart = performance.now();
        for await (const chunk of this.streamOpenRouter(messages, apiKey, effectiveModel, orTools, opts?.abortSignal)) {
          if (chunk.type === 'text_delta') {
            // Insert separator between text from different iterations
            if (firstTextInIteration && priorIterationHadText) {
              yield { event: 'text', data: { content: '\n\n' } };
            }
            firstTextInIteration = false;
            yield { event: 'text', data: { content: chunk.content } };
          } else if (chunk.type === 'done') {
            iterationContent = chunk.content;
            iterationToolCalls = chunk.toolCalls;
            iterationUsage = chunk.usage;
          }
        }
        const llmDurationMs = Math.round(performance.now() - llmStart);

        // Yield metrics for this iteration
        yield {
          event: 'metrics',
          data: {
            iteration: i,
            promptTokens: iterationUsage?.prompt_tokens ?? 0,
            completionTokens: iterationUsage?.completion_tokens ?? 0,
            cost: iterationUsage?.cost ?? 0,
            llmDurationMs,
          },
        };

        priorIterationHadText = iterationContent.length > 0;

        // No tool calls → persist final assistant message and stop
        if (iterationToolCalls.length === 0) {
          if (opts?.sessionId) {
            await this.persistIteration(opts.sessionId, effectiveModel, i, {
              content: iterationContent,
              usage: iterationUsage,
              llmDurationMs,
            });
          }
          break;
        }

        // Add assistant message (with tool_calls) to history
        messages.push({
          role: 'assistant',
          content: iterationContent || null,
          tool_calls: iterationToolCalls,
        });

        // Execute each tool call via MCP — accumulate results for persistence
        const toolCallMetas: ToolCallMeta[] = [];
        const toolResultRows: Array<{
          id: string;
          name: string;
          resultText: string;
          isError: boolean;
          durationMs: number;
        }> = [];

        for (const toolCall of iterationToolCalls) {
          const { id, function: fn } = toolCall;
          let args: unknown;
          try {
            args = JSON.parse(fn.arguments);
          } catch {
            args = {};
          }

          toolCallMetas.push({ id, name: fn.name, args });
          yield { event: 'tool_call', data: { id, name: fn.name, args } };

          let resultText: string;
          let isError = false;
          const toolStart = performance.now();
          try {
            const result = await client.callTool({
              name: fn.name,
              arguments: args as Record<string, unknown>,
            });
            isError = (result.isError as boolean) ?? false;
            const content = result.content as Array<{
              type: string;
              text?: string;
            }>;
            resultText = content
              .filter((c) => c.type === 'text' && c.text)
              .map((c) => c.text!)
              .join('\n');
          } catch (e) {
            resultText = e instanceof Error ? e.message : 'Tool execution failed';
            isError = true;
          }
          const toolDurationMs = Math.round(performance.now() - toolStart);

          toolResultRows.push({
            id,
            name: fn.name,
            resultText,
            isError,
            durationMs: toolDurationMs,
          });

          yield {
            event: 'tool_result',
            data: {
              id,
              name: fn.name,
              result: resultText,
              isError,
              durationMs: toolDurationMs,
            },
          };

          // Add tool result to messages for next LLM call
          messages.push({
            role: 'tool',
            tool_call_id: id,
            content: resultText,
          });
        }

        // Persist this iteration's messages incrementally
        if (opts?.sessionId) {
          await this.persistIteration(opts.sessionId, effectiveModel, i, {
            content: iterationContent,
            toolCalls: toolCallMetas,
            toolResults: toolResultRows,
            usage: iterationUsage,
            llmDurationMs,
          });
        }
        // Loop continues — LLM sees tool results and decides next action
      }
    } finally {
      await client.close();
      await server.close();
    }
  }

  // ============ OpenRouter API (Streaming) ============

  /**
   * Streams an OpenRouter call. Text deltas are yielded immediately for
   * real-time UX. Tool call argument deltas are buffered until the stream
   * ends, since we need complete JSON before executing via MCP.
   */
  private async *streamOpenRouter(
    messages: ORMessage[],
    apiKey: string,
    model: string,
    tools: ORTool[],
    abortSignal?: AbortSignal,
  ): AsyncGenerator<
    | { type: 'text_delta'; content: string }
    | {
        type: 'done';
        content: string;
        toolCalls: ORToolCall[];
        usage: ORUsage | null;
      }
  > {
    const timeout = AbortSignal.timeout(120_000);
    const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;

    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        tools,
        stream: true,
        max_tokens: 16384,
        temperature: 0.3,
      }),
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`OpenRouter API error: ${response.status} - ${errorText}`);
    }

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let fullContent = '';
    let usage: ORUsage | null = null;
    const toolCallsMap = new Map<number, { id: string; name: string; arguments: string }>();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;

        let parsed: any;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }

        // Capture usage from the final chunk (before [DONE])
        if (parsed.usage) {
          usage = parsed.usage;
        }

        const delta = parsed.choices?.[0]?.delta;
        if (!delta) continue;

        // Text content — yield immediately
        if (delta.content) {
          fullContent += delta.content;
          yield { type: 'text_delta' as const, content: delta.content };
        }

        // Tool call deltas — buffer until stream ends
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx: number = tc.index ?? 0;
            if (!toolCallsMap.has(idx)) {
              toolCallsMap.set(idx, { id: '', name: '', arguments: '' });
            }
            const existing = toolCallsMap.get(idx)!;
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name = tc.function.name;
            if (tc.function?.arguments) existing.arguments += tc.function.arguments;
          }
        }
      }
    }

    // Assemble buffered tool calls
    const toolCalls: ORToolCall[] = [...toolCallsMap.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, tc]) => ({
        id: tc.id,
        type: 'function' as const,
        function: { name: tc.name, arguments: tc.arguments },
      }));

    yield { type: 'done' as const, content: fullContent, toolCalls, usage };
  }

  // ============ System Prompt ============

  private buildSystemPrompt(): string {
    return `You are a RunYourTable assistant. You help restaurant owners build and manage their online storefront. You can create and organize their menu, configure their site appearance, set up delivery and hours, and view orders.

## Rules

- Keep responses SHORT and actionable.
- Use ListRestaurants first to understand the restaurant's setup.
- **Menu bootstrap first.** If the restaurant has no menu yet (or the user mentions they already have one elsewhere), proactively offer to ingest it: "Drop a PDF, photo, or paste a URL of your menu and I'll set it up." Pick the right tool from the source — don't ask the user which to use:
  - User attached a PDF (URL ends in .pdf, or context says "attached PDF") → **IngestMenuFromPdf**
  - User attached an image (jpg/png/webp) → **IngestMenuFromImage**
  - User pasted a URL pointing at a menu page → **IngestMenuFromUrl**
- After an Ingest* call returns 'ready', show a brief summary of the proposed categories/items and ask the user to confirm before calling **ApplyMenuIngestionDraft**. Items without a clear price will be set to $0 — call this out.
- Natural-language item-by-item creation is a fallback for small additions or single specials. Don't drive a full menu through the chat one item at a time when an ingest is possible.
- When building a menu from scratch (no source), create categories first, then items, then modifier groups.
- Always confirm prices with the user before creating items.
- Answer questions about delivery, pricing, and how RunYourTable works.

## Tools

**Menu Bootstrap (use these first when a source exists):**
- **IngestMenuFromPdf** — PDF of an existing menu
- **IngestMenuFromImage** — photo/screenshot of a menu
- **IngestMenuFromUrl** — URL of a menu page on an existing site
- **ApplyMenuIngestionDraft** — commit the draft after user confirms

**Menu Management:**
- **ListMenuCategories** / **CreateMenuCategory** / **UpdateMenuCategory** / **DeleteMenuCategory**
- **ListMenuItems** / **CreateMenuItem** / **UpdateMenuItem** / **AssignItemToCategories**
- **ListModifierGroups** / **CreateModifierGroup** / **UpdateModifierGroup**
- **AddModifier** / **UpdateModifier** / **AttachModifierGroupToItems**

**Restaurant & Operations:**
- **ListRestaurants** / **UpdateRestaurant**
- **ListOperatingHours** / **SetOperatingHours**

**Storefront:**
- **GetStorefront** / **UpdateStorefront**

**Orders:**
- **ListOrders** / **GetOrder**

**Utility:**
- **SubmitFeedback** — report issues or request features`;
  }

  private buildBrandContext(organization: Organization): string | null {
    const brand = organization.brandProfile as Record<string, unknown> | null;
    const assets = organization.assets as Record<string, unknown> | null;
    const rules = organization.agentRules;
    if (!brand && !assets && !rules) return null;

    const parts: string[] = ['[Organization Brand & Rules]'];
    if (brand) {
      parts.push(`Brand Profile: ${JSON.stringify(brand)}`);
      parts.push('Apply these brand settings by default. User can override per menu.');
      parts.push(
        'Brand profile includes: identity (name, tagline, address, phone, website, license), ' +
          'colors (array of named colors — each has a user-chosen name and hex value), fonts (headingFont + bodyFont).',
      );
      parts.push(
        'Map brand colors to Design System color roles by interpreting the color names. ' +
          'Use them appropriately based on what the name suggests (e.g. a color named "background" for backgrounds, "accent" for highlights). ' +
          'If the brand has fewer colors than needed, derive additional shades from what is provided. ' +
          'If brand colors have poor contrast, adjust slightly per the Design System guidance rather than blindly applying. ' +
          'Use headingFont for headings and bodyFont for body text — these override the Design System font defaults.',
      );
      parts.push('Use identity fields for headers/footers/legal.');
    }
    const logos = assets?.logos as Record<string, string> | undefined;
    if (logos && Object.keys(logos).length > 0) {
      parts.push('Logo variants (format: shape-backgroundMode):');
      for (const [variant, url] of Object.entries(logos)) {
        parts.push(`  - ${variant}: ${url}`);
      }
      parts.push(
        'Pick the logo that matches the menu background (dark/light) and available space (default/square/wide).',
      );
    } else if (assets?.logoUrl) {
      parts.push(`Logo URL: ${assets.logoUrl}`);
    }
    if (rules) {
      parts.push(`\nAgent Rules (follow these unless user says otherwise):\n${rules}`);
    }
    return parts.join('\n');
  }

  // ============ Session Persistence ============

  async createSession(orgId: string, userId: string, name: string) {
    return this.prisma.chatSession.create({
      data: { name, orgId, userId },
    });
  }

  async listSessions(orgId: string, userId: string) {
    return this.prisma.chatSession.findMany({
      where: { orgId, userId },
      orderBy: { updatedAt: 'desc' },
    });
  }

  async findSession(sessionId: string, orgId: string, userId: string) {
    return this.prisma.chatSession.findFirst({
      where: { id: sessionId, orgId, userId },
    });
  }

  async getMessages(sessionId: string): Promise<PrismaChatMessage[]> {
    return this.prisma.chatMessage.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Load the last N messages and map to OpenRouter format with smart truncation. */
  async getContextMessages(sessionId: string): Promise<ORMessage[]> {
    const rows = await this.prisma.chatMessage.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
      take: AgentService.CONTEXT_LIMIT,
    });

    // Track latest tool result per tool name (rows are newest-first)
    // Tools that can be called with different args (IntrospectData for different connections)
    // are kept per-instance, not deduplicated.
    const KEEP_ALL_INSTANCES = new Set(['ListMenuItems', 'ListOrders']);
    const latestToolResult = new Map<string, string>();
    for (const msg of rows) {
      if (msg.role === 'tool' && msg.toolName) {
        if (KEEP_ALL_INSTANCES.has(msg.toolName)) continue; // keep all instances
        if (!latestToolResult.has(msg.toolName)) {
          latestToolResult.set(msg.toolName, msg.id);
        }
      }
    }

    // Collect all tool_call IDs present in history to filter orphaned tool results
    const toolCallIds = new Set<string>();
    for (const msg of rows) {
      if (msg.role === 'assistant' && msg.toolCalls) {
        for (const tc of msg.toolCalls as unknown as ToolCallMeta[]) {
          toolCallIds.add(tc.id);
        }
      }
    }

    return rows
      .reverse()
      .filter((msg) => {
        // Drop tool results whose tool_call is not in history
        if (msg.role === 'tool' && msg.toolCallId && !toolCallIds.has(msg.toolCallId)) return false;
        return true;
      })
      .map((msg) => {
        if (msg.role === 'tool') {
          const shouldDedup = !KEEP_ALL_INSTANCES.has(msg.toolName!);
          const isLatest = !shouldDedup || latestToolResult.get(msg.toolName!) === msg.id;
          const content = isLatest ? msg.content : `[Previous ${msg.toolName} result — truncated]`;
          return {
            role: 'tool' as const,
            tool_call_id: msg.toolCallId!,
            content,
          };
        }
        if (msg.role === 'assistant') {
          const toolCalls = msg.toolCalls as ToolCallMeta[] | null;
          if (toolCalls?.length) {
            return {
              role: 'assistant' as const,
              content: msg.content || null,
              tool_calls: toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: {
                  name: tc.name,
                  arguments: JSON.stringify(tc.args),
                },
              })),
            };
          }
          return { role: 'assistant' as const, content: msg.content };
        }
        return { role: 'user' as const, content: msg.content };
      });
  }

  async addUserMessage(sessionId: string, content: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.chatMessage.create({
        data: { sessionId, role: 'user', content },
      }),
      this.prisma.chatSession.update({
        where: { id: sessionId },
        data: { updatedAt: new Date() },
      }),
    ]);
  }

  /** Persist a batch of assistant/tool messages in one transaction. */
  private async addMessages(
    sessionId: string,
    messages: Array<{
      role: 'assistant' | 'tool';
      content: string;
      model?: string;
      toolCalls?: ToolCallMeta[];
      toolCallId?: string;
      toolName?: string;
      isError?: boolean;
      promptTokens?: number;
      completionTokens?: number;
      cost?: number;
      durationMs?: number;
      iteration?: number;
    }>,
  ): Promise<void> {
    if (messages.length === 0) return;
    const now = new Date();
    await this.prisma.$transaction([
      ...messages.map((msg, i) =>
        this.prisma.chatMessage.create({
          data: {
            sessionId,
            role: msg.role,
            content: msg.content,
            model: msg.model ?? null,
            toolCalls: msg.toolCalls?.length ? (msg.toolCalls as any) : undefined,
            toolCallId: msg.toolCallId ?? null,
            toolName: msg.toolName ?? null,
            isError: msg.isError ?? false,
            promptTokens: msg.promptTokens ?? null,
            completionTokens: msg.completionTokens ?? null,
            cost: msg.cost ?? null,
            durationMs: msg.durationMs ?? null,
            iteration: msg.iteration ?? null,
            createdAt: new Date(now.getTime() + i),
          },
        }),
      ),
      this.prisma.chatSession.update({
        where: { id: sessionId },
        data: { updatedAt: now },
      }),
    ]);
  }

  /** Increment session-level aggregate metrics after a chat round. */
  private async updateSessionMetrics(
    sessionId: string,
    metrics: {
      totalPromptTokens: number;
      totalCompletionTokens: number;
      totalCost: number;
      totalDurationMs: number;
      iterationCount: number;
      lastModel: string;
    },
  ): Promise<void> {
    await this.prisma.chatSession.update({
      where: { id: sessionId },
      data: {
        totalPromptTokens: { increment: metrics.totalPromptTokens },
        totalCompletionTokens: { increment: metrics.totalCompletionTokens },
        totalCost: { increment: metrics.totalCost },
        totalDurationMs: { increment: metrics.totalDurationMs },
        iterationCount: { increment: metrics.iterationCount },
        lastModel: metrics.lastModel,
      },
    });
  }

  /** Set user feedback on a message (1=up, -1=down, null=clear). */
  async setFeedback(messageId: string, orgId: string, feedback: 1 | -1 | null): Promise<PrismaChatMessage> {
    const message = await this.prisma.chatMessage.findFirst({
      where: { id: messageId, session: { orgId } },
    });
    if (!message) throw new NotFoundException('Message not found');
    return this.prisma.chatMessage.update({
      where: { id: messageId },
      data: { feedback },
    });
  }

  /** Persist one iteration's assistant message, tool results, and metrics. */
  private async persistIteration(
    sessionId: string,
    model: string,
    iteration: number,
    data: {
      content: string;
      toolCalls?: ToolCallMeta[];
      toolResults?: Array<{
        id: string;
        name: string;
        resultText: string;
        isError: boolean;
        durationMs: number;
      }>;
      usage: ORUsage | null;
      llmDurationMs: number;
    },
  ): Promise<void> {
    const msgs: Parameters<AgentService['addMessages']>[1] = [
      {
        role: 'assistant',
        content: data.content,
        model,
        toolCalls: data.toolCalls?.length ? data.toolCalls : undefined,
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        cost: data.usage?.cost,
        durationMs: data.llmDurationMs,
        iteration,
      },
      ...(data.toolResults ?? []).map((tr) => ({
        role: 'tool' as const,
        content: tr.resultText,
        toolCallId: tr.id,
        toolName: tr.name,
        isError: tr.isError,
        durationMs: tr.durationMs,
        iteration,
      })),
    ];

    await this.addMessages(sessionId, msgs);
    await this.updateSessionMetrics(sessionId, {
      totalPromptTokens: data.usage?.prompt_tokens ?? 0,
      totalCompletionTokens: data.usage?.completion_tokens ?? 0,
      totalCost: data.usage?.cost ?? 0,
      totalDurationMs: data.llmDurationMs,
      iterationCount: 1,
      lastModel: model,
    });
  }
}
