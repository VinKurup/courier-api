import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from './roles.decorator';
import type { Request } from 'express';
import { Socket } from 'socket.io';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // if no roles decorator then we can skip
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredRoles) return true;

    // get the user's org role from request or socket data (set by AuthGuard)
    let role: string | undefined;
    if (context.getType() === 'ws') {
      role = context.switchToWs().getClient<Socket>().data?.role as string | undefined;
    } else {
      role = context.switchToHttp().getRequest<Request>().role;
    }
    if (!role) {
      throw new ForbiddenException('No role found for user');
    }

    // check the user's role matches at least one of the required roles
    if (!requiredRoles.includes(role)) {
      throw new ForbiddenException('Insufficient role for this resource');
    }

    return true;
  }
}
