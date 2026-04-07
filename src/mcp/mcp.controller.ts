import { Controller, Post, Get, Delete, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Roles } from 'src/auth/roles.decorator';
import { Public } from 'src/auth/public.decorator';
import { McpService } from './mcp.service';

@Controller('mcp')
export class McpController {
  constructor(private readonly mcpService: McpService) {}

  /** MCP Streamable HTTP endpoint (stateless). */
  @Post()
  @Roles('org:admin')
  async handlePost(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.mcpService.handleRequest(req as unknown as IncomingMessage, res as unknown as ServerResponse, req.body, {
      organization: req.organization!,
      userId: req.user?.id,
    });
  }

  /** MCP spec requires GET to return 405 in stateless mode. */
  @Get()
  @Public()
  handleGet(@Res() res: Response): void {
    res
      .set('Allow', 'POST')
      .status(405)
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST.' },
        id: null,
      });
  }

  /** MCP spec requires DELETE to return 405 in stateless mode. */
  @Delete()
  @Public()
  handleDelete(@Res() res: Response): void {
    res
      .set('Allow', 'POST')
      .status(405)
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST.' },
        id: null,
      });
  }
}
