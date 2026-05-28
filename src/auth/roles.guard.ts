import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from './roles.decorator';
import type { Request } from 'express';
import { Socket } from 'socket.io';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredRoles) return true;

    let role: string | undefined;
    if (context.getType() === 'ws') {
      role = context.switchToWs().getClient<Socket>().data?.role as string | undefined;
    } else {
      role = context.switchToHttp().getRequest<Request>().role;
    }
    if (!role) {
      throw new ForbiddenException('No role found for user');
    }

    if (!requiredRoles.includes(role)) {
      throw new ForbiddenException('Insufficient role for this resource');
    }

    return true;
  }
}
