import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AuthService } from './auth.service';
import { IS_SHOPPER_AUTH_KEY } from './shopper-auth.decorator';

@Injectable()
export class ShopperAuthGuard implements CanActivate {
  constructor(
    private readonly authService: AuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isShopperAuth = this.reflector.getAllAndOverride<boolean>(IS_SHOPPER_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!isShopperAuth) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) {
      throw new UnauthorizedException('No shopper authentication token provided');
    }

    request.shopper = await this.authService.verifyShopperToken(token);
    return true;
  }
}
