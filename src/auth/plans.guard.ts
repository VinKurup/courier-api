import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PLANS_KEY, SKIP_PLAN_CHECK_KEY } from './plans.decorator';
import { IS_PUBLIC_KEY } from './public.decorator';
import type { Request } from 'express';
import { Socket } from 'socket.io';

@Injectable()
export class PlansGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const skipPlanCheck = this.reflector.getAllAndOverride<boolean>(SKIP_PLAN_CHECK_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skipPlanCheck) return true;

    let plan: string | undefined;

    if (context.getType() === 'ws') {
      const client = context.switchToWs().getClient<Socket>();
      plan = client.data?.plan;
    } else {
      const req = context.switchToHttp().getRequest<Request>();
      plan = req.plan;
    }

    if (!plan || plan === 'free') {
      throw new ForbiddenException('An active subscription is required. Please subscribe to a plan.');
    }

    // If specific plans are required, check against them
    const requiredPlans = this.reflector.getAllAndOverride<string[]>(PLANS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiredPlans && !requiredPlans.includes(plan)) {
      throw new ForbiddenException('Your current plan does not include this feature. Please upgrade.');
    }

    return true;
  }
}
