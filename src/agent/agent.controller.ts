import { Controller, Get, Post, Patch, Body, Param, Req, Res, NotFoundException, HttpCode } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiResponse } from '@nestjs/swagger';
import * as Sentry from '@sentry/nestjs';
import type { Request, Response } from 'express';
import { Roles } from 'src/auth/roles.decorator';
import { AgentService } from './agent.service';
import { AgentChatDto } from './dto/agent-chat.dto';
import { SetFeedbackDto } from './dto/set-feedback.dto';
import { ChatSession } from './entities/chat-session.entity';
import { ChatMessage } from './entities/chat-message.entity';

@Controller('agent')
@Roles('org:admin')
export class AgentController {
  constructor(private readonly agentService: AgentService) {}

  @Post('chat')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Chat with the LeafLayout agent (SSE stream)',
    description:
      'Streams Server-Sent Events (SSE):\n' +
      '- `session` — emitted when a new session is auto-created\n' +
      '- `text` — LLM text content\n' +
      '- `tool_call` — agent calling an MCP tool: `{id, name, args}`\n' +
      '- `tool_result` — tool execution result: `{id, name, result, isError, durationMs}`\n' +
      '- `metrics` — per-iteration usage: `{iteration, promptTokens, completionTokens, cost, llmDurationMs}`\n' +
      '- `error` — error details\n' +
      '- `done` — end of stream with totals',
  })
  @ApiProduces('text/event-stream')
  @ApiResponse({
    status: 200,
    description:
      'SSE stream. Events: `session`, `text` (tokens), `tool_call` (MCP tool invocation), `tool_result` (tool output), `metrics` (per-iteration usage), `error`, `done`.',
  })
  async chat(@Req() req: Request, @Res() res: Response, @Body() dto: AgentChatDto): Promise<void> {
    const organization = req.organization!;
    const userId = req.user!.id;

    // SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    // Abort the agent loop when the client disconnects
    const abortController = new AbortController();
    res.on('close', () => abortController.abort());

    try {
      // Validate session belongs to this user/org
      const session = await this.agentService.findSession(dto.sessionId, organization.id, userId);
      if (!session) {
        throw new NotFoundException(`Session ${dto.sessionId} not found`);
      }
      const sessionId = dto.sessionId;
      const contextMessages = await this.agentService.getContextMessages(sessionId);

      // Persist user message
      await this.agentService.addUserMessage(sessionId, dto.message);

      // Stream agent response — service handles persistence per iteration
      let totalPromptTokens = 0;
      let totalCompletionTokens = 0;
      let totalCost = 0;
      let totalDurationMs = 0;
      let lastIteration = 0;

      for await (const event of this.agentService.chat(dto.message, dto.model, organization, contextMessages, {
        userId,
        sessionId,
        context: dto.context,
        agentType: dto.agentType,
        abortSignal: abortController.signal,
      })) {
        if (event.event === 'metrics') {
          lastIteration = event.data.iteration;
          totalPromptTokens += event.data.promptTokens;
          totalCompletionTokens += event.data.completionTokens;
          totalCost += event.data.cost;
          totalDurationMs += event.data.llmDurationMs;
        }
        if (!res.destroyed) {
          res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
        }
      }

      if (!res.destroyed) {
        res.write(
          `event: done\ndata: ${JSON.stringify({
            promptTokens: totalPromptTokens,
            completionTokens: totalCompletionTokens,
            cost: totalCost,
            durationMs: totalDurationMs,
            iterations: lastIteration + 1,
          })}\n\n`,
        );
      }
    } catch (e) {
      Sentry.captureException(e);
      if (!res.destroyed) {
        const message = e instanceof Error ? e.message : 'Unknown error';
        res.write(`event: error\ndata: ${JSON.stringify({ message })}\n\n`);
        res.write(`event: done\ndata: {}\n\n`);
      }
    }

    res.end();
  }

  /** Create a new agent chat session */
  @Post('sessions')
  async createSession(@Req() req: Request, @Body() body: { name: string }): Promise<ChatSession> {
    return this.agentService.createSession(
      req.organization!.id,
      req.user!.id,
      body.name,
    ) as unknown as Promise<ChatSession>;
  }

  /** List agent chat sessions for the current user */
  @Get('sessions')
  async listSessions(@Req() req: Request): Promise<ChatSession[]> {
    return this.agentService.listSessions(req.organization!.id, req.user!.id) as unknown as Promise<ChatSession[]>;
  }

  /** Get all messages in an agent chat session */
  @Get('sessions/:sessionId/messages')
  async getSessionMessages(@Req() req: Request, @Param('sessionId') sessionId: string): Promise<ChatMessage[]> {
    const session = await this.agentService.findSession(sessionId, req.organization!.id, req.user!.id);
    if (!session) {
      throw new NotFoundException(`Session ${sessionId} not found`);
    }
    return this.agentService.getMessages(sessionId) as unknown as Promise<ChatMessage[]>;
  }

  /** Set user feedback on a message */
  @Patch('messages/:messageId/feedback')
  @HttpCode(200)
  async setFeedback(
    @Req() req: Request,
    @Param('messageId') messageId: string,
    @Body() dto: SetFeedbackDto,
  ): Promise<ChatMessage> {
    return this.agentService.setFeedback(
      messageId,
      req.organization!.id,
      dto.feedback,
    ) as unknown as Promise<ChatMessage>;
  }
}
