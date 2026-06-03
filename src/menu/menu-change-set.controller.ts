import { Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from 'src/auth/roles.decorator';
import { MenuChangeSetService, type MenuChangeSet } from './menu-change-set.service';

@ApiTags('menu')
@Controller('menu/change-set')
@Roles('org:admin')
export class MenuChangeSetController {
  constructor(private readonly service: MenuChangeSetService) {}

  /** The operator's pending, unconfirmed menu changes (or null if none). */
  @Get()
  @ApiOperation({ summary: 'Get the active staged menu change-set' })
  getActive(@Req() req: Request): Promise<MenuChangeSet | null> {
    return this.service.getActive(req.organization!.id);
  }

  /** Apply every staged op in one transaction, then clear the set. */
  @Post('confirm')
  @HttpCode(201)
  @ApiOperation({ summary: 'Confirm and apply the staged menu change-set' })
  confirm(@Req() req: Request): Promise<{ applied: number }> {
    return this.service.confirm(req.organization!.id);
  }

  /** Drop the staged change-set without applying it. */
  @Post('discard')
  @HttpCode(200)
  @ApiOperation({ summary: 'Discard the staged menu change-set' })
  async discard(@Req() req: Request): Promise<{ discarded: true }> {
    await this.service.discard(req.organization!.id);
    return { discarded: true };
  }
}
