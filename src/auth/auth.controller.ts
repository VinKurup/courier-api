import { Controller, Get, Req, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { Me } from './entities/me.entity';
import { SkipPlanCheck } from './plans.decorator';

@Controller()
export class AuthController {
  /** Get the current user + active organization context */
  @Get('me')
  @SkipPlanCheck()
  me(@Req() req: Request): Me {
    if (!req.user) {
      throw new UnauthorizedException();
    }
    if (!req.organization?.id) {
      throw new ForbiddenException('Active organization context required');
    }
    if (!req.role) {
      throw new ForbiddenException('User role in organization is required');
    }
    return {
      ...req.user,
      organizationId: req.organization.id,
      role: req.role,
      plan: req.plan ?? 'free',
    };
  }
}
