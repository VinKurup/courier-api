import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TAGS_KEY } from './tags.decorator';
import type { Request } from 'express';
import { Operator } from 'src/generated/prisma/client';
import { Socket } from 'socket.io';

@Injectable()
export class TagsGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredTags = this.reflector.getAllAndOverride<string[]>(TAGS_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredTags) return true;

    let user: Operator | undefined;
    if (context.getType() === 'ws') {
      user = context.switchToWs().getClient<Socket>().data?.user;
    } else {
      user = context.switchToHttp().getRequest<Request>().user;
    }
    if (!user) {
      throw new ForbiddenException('No user found');
    }

    if (!requiredTags.some((tag) => user.tags.includes(tag as any))) {
      throw new ForbiddenException('User does not have a required tag');
    }

    return true;
  }
}
