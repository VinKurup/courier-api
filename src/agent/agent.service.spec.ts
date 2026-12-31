import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Test } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { AgentService } from './agent.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { McpService } from '../mcp/mcp.service.js';
import type { AgentEvent } from './agent.service.js';
import { modelRequestForAgentType, withBackup } from './composer-model';

// ============ Helpers ============

function createMockPrisma() {
  return {
    chatSession: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    chatMessage: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    $transaction: vi.fn().mockResolvedValue([]),
  };
}

const fakeOrg = {
  id: 'org_1',
  name: 'Test Org',
  plan: 'pro_org',
} as any;

/** Collect all events from the async generator. */
async function collectEvents(gen: AsyncGenerator<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of gen) {
    events.push(event);
  }
  return events;
}

// ============ Tests ============

describe('AgentService', () => {
  let service: AgentService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let mcpService: { createServer: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    prisma = createMockPrisma();
    mcpService = { createServer: vi.fn() };

    const module = await Test.createTestingModule({
      providers: [
        AgentService,
        { provide: PrismaService, useValue: prisma },
        { provide: McpService, useValue: mcpService },
      ],
    }).compile();

    service = module.get(AgentService);
  });

  // ============ Session management ============

  describe('listSessions', () => {
    it('queries sessions by org and user', async () => {
      prisma.chatSession.findMany.mockResolvedValue([{ id: 's1', name: 'Session 1' }]);

      const result = await service.listSessions('org_1', 'user_1');

      expect(result).toHaveLength(1);
      expect(prisma.chatSession.findMany).toHaveBeenCalledWith({
        where: { orgId: 'org_1', userId: 'user_1' },
        orderBy: { updatedAt: 'desc' },
      });
    });
  });

  describe('findSession', () => {
    it('scopes by session ID, org, and user', async () => {
      prisma.chatSession.findFirst.mockResolvedValue({ id: 's1' });

      await service.findSession('s1', 'org_1', 'user_1');

      expect(prisma.chatSession.findFirst).toHaveBeenCalledWith({
        where: { id: 's1', orgId: 'org_1', userId: 'user_1' },
      });
    });
  });

  describe('addUserMessage', () => {
    it('creates message and touches session updatedAt in transaction', async () => {
      await service.addUserMessage('s1', 'Hello');

      expect(prisma.$transaction).toHaveBeenCalledOnce();
      expect(prisma.chatMessage.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          sessionId: 's1',
          role: 'user',
          content: 'Hello',
        }),
      });
      expect(prisma.chatSession.update).toHaveBeenCalledWith({
        where: { id: 's1' },
        data: { updatedAt: expect.any(Date) },
      });
    });
  });

  describe('getContextMessages', () => {
    it('maps user messages to ORMessage format', async () => {
      prisma.chatMessage.findMany.mockResolvedValue([
        { role: 'user', content: 'Hello', toolCalls: null, toolCallId: null },
      ]);

      const result = await service.getContextMessages('s1');

      expect(result).toEqual([{ role: 'user', content: 'Hello' }]);
    });

    it('maps assistant messages with tool calls', async () => {
      prisma.chatMessage.findMany.mockResolvedValue([
        {
          role: 'assistant',
          content: 'Let me check',
          toolCalls: [{ id: 'tc1', name: 'ListGraphs', args: {} }],
          toolCallId: null,
        },
      ]);

      const result = await service.getContextMessages('s1');

      expect(result[0].role).toBe('assistant');
      expect(result[0].tool_calls).toHaveLength(1);
      expect(result[0].tool_calls![0].function.name).toBe('ListGraphs');
    });

    it('maps tool result messages', async () => {
      // Rows returned newest-first (orderBy: desc), reversed internally
      prisma.chatMessage.findMany.mockResolvedValue([
        {
          id: 'msg2',
          role: 'tool',
          content: '{"connections": []}',
          toolCallId: 'tc1',
          toolCalls: null,
          toolName: 'ListRestaurants',
        },
        {
          id: 'msg1',
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'tc1', name: 'ListRestaurants', args: {} }],
          toolCallId: null,
          toolName: null,
        },
      ]);

      const result = await service.getContextMessages('s1');

      expect(result[1]).toEqual({
        role: 'tool',
        tool_call_id: 'tc1',
        content: '{"connections": []}',
      });
    });

    it('limits to 20 most recent messages', async () => {
      prisma.chatMessage.findMany.mockResolvedValue([]);

      await service.getContextMessages('s1');

      expect(prisma.chatMessage.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20 }));
    });

    it('reverses messages to chronological order', async () => {
      prisma.chatMessage.findMany.mockResolvedValue([
        { role: 'user', content: 'Second', toolCalls: null, toolCallId: null },
        { role: 'user', content: 'First', toolCalls: null, toolCallId: null },
      ]);

      const result = await service.getContextMessages('s1');

      // findMany orders desc (newest first), result should be reversed
      expect(result[0].content).toBe('First');
      expect(result[1].content).toBe('Second');
    });
  });

  describe('setFeedback', () => {
    it('updates feedback on existing message', async () => {
      prisma.chatMessage.findFirst.mockResolvedValue({ id: 'msg1' });
      prisma.chatMessage.update.mockResolvedValue({ id: 'msg1', feedback: 1 });

      await service.setFeedback('msg1', 'org_1', 1);

      expect(prisma.chatMessage.update).toHaveBeenCalledWith({
        where: { id: 'msg1' },
        data: { feedback: 1 },
      });
    });

    it('throws NotFoundException for message not in org', async () => {
      prisma.chatMessage.findFirst.mockResolvedValue(null);

      await expect(service.setFeedback('bad', 'org_1', 1)).rejects.toThrow(NotFoundException);
    });

    it('clears feedback with null', async () => {
      prisma.chatMessage.findFirst.mockResolvedValue({ id: 'msg1' });
      prisma.chatMessage.update.mockResolvedValue({
        id: 'msg1',
        feedback: null,
      });

      await service.setFeedback('msg1', 'org_1', null);

      expect(prisma.chatMessage.update).toHaveBeenCalledWith({
        where: { id: 'msg1' },
        data: { feedback: null },
      });
    });
  });

  // ============ chat() generator ============

  describe('chat', () => {
    it('yields error when OPENROUTER_API_KEY is missing', async () => {
      const originalKey = process.env.OPENROUTER_API_KEY;
      delete process.env.OPENROUTER_API_KEY;

      try {
        const events = await collectEvents(service.chat('Hello', 'test-model', fakeOrg, [], { agentType: 'menu' }));

        expect(events).toHaveLength(1);
        expect(events[0].event).toBe('error');
        expect((events[0] as any).data.message).toContain('OPENROUTER_API_KEY');
      } finally {
        if (originalKey) process.env.OPENROUTER_API_KEY = originalKey;
      }
    });
  });
});

describe('model settings', () => {
  it('uses Sonnet for menu and storefront, and the cheap model for promo', () => {
    expect(modelRequestForAgentType('menu').models[0]).toBe('anthropic/claude-sonnet-4.6');
    expect(modelRequestForAgentType('storefront').models[0]).toBe('anthropic/claude-sonnet-4.6');
    expect(modelRequestForAgentType('promo').models[0]).toBe('openai/gpt-6-luna');
  });

  it('caps the price at twice the dearer of the two models', () => {
    expect(withBackup('anthropic/claude-haiku-4.5', 'openai/gpt-6.2-sol')).toEqual({
      models: ['anthropic/claude-haiku-4.5', 'openai/gpt-6.2-sol'],
      provider: { max_price: { prompt: 4, completion: 20 } },
    });
  });
});

describe('chat requests to OpenRouter', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('marks the prompt for caching and saves the model that answered', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test');
    const chunk = {
      model: 'openai/gpt-6.2-sol',
      choices: [{ delta: { content: 'Hi' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    const fetchMock = vi.fn().mockResolvedValue(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`));
    vi.stubGlobal('fetch', fetchMock);
    const prisma = createMockPrisma();
    const mcpService = {
      createServer: () => {
        const server = new Server({ name: 'test', version: '1' }, { capabilities: { tools: {} } });
        server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
        return server;
      },
    };
    const service = new AgentService(prisma as any, mcpService as any);

    await collectEvents(service.chat('Hello', '', fakeOrg, [], { agentType: 'menu', sessionId: 's1' }));

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ ...modelRequestForAgentType('menu'), cache_control: { type: 'ephemeral' } });
    expect(body.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' });
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'Hello' });
    expect(prisma.chatMessage.create.mock.calls[0][0].data.model).toBe('openai/gpt-6.2-sol');
  });
});
