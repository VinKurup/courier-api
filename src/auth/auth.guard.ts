import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { Reflector } from '@nestjs/core';
import { IS_PUBLIC_KEY } from './public.decorator';
import { IS_SHOPPER_AUTH_KEY } from './shopper-auth.decorator';
import { IS_BRIDGED_SHOPPER_AUTH_KEY } from './bridged-shopper-auth.decorator';
import { AuthService } from './auth.service';
import { Socket } from 'socket.io';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly authService: AuthService,
    private reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const isShopperAuth = this.reflector.getAllAndOverride<boolean>(IS_SHOPPER_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isShopperAuth) return true;

    // Cookie-bridge shopper routes authenticate via BridgedShopperAuthGuard, not
    // the operator Bearer token — skip operator auth here (mirrors @ShopperAuth).
    const isBridgedShopperAuth = this.reflector.getAllAndOverride<boolean>(IS_BRIDGED_SHOPPER_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isBridgedShopperAuth) return true;

    if (context.getType() === 'ws') {
      return this.authenticateWs(context);
    }
    return this.authenticateHttp(context);
  }

  private async authenticateHttp(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();

    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) {
      throw new UnauthorizedException('No authentication token provided');
    }

    const result = await this.authService.authenticate(token);
    request.user = result.user;
    request.organization = result.organization;
    request.role = result.role;
    request.plan = result.plan;
    request.authMethod = result.authMethod;
    return true;
  }

  private async authenticateWs(context: ExecutionContext): Promise<boolean> {
    const client = context.switchToWs().getClient<Socket>();

    if (client.data?.user) return true;

    const token =
      (client.handshake.auth?.token as string | undefined) ??
      this.extractBearerToken(client.handshake.headers.authorization);
    if (!token) {
      throw new UnauthorizedException('No authentication token provided');
    }

    const result = await this.authService.authenticate(token);
    client.data = { ...client.data, ...result };
    return true;
  }

  private extractBearerToken(header?: string): string | undefined {
    if (!header) return undefined;
    const [type, token] = header.split(' ');
    return type === 'Bearer' ? token : undefined;
  }
}
