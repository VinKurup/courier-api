import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { ApiKeysService } from 'src/api-keys/api-keys.service';

/** Accepts only POS keys. The restaurant comes from the key, never from the request. */
@Injectable()
export class PosGuard implements CanActivate {
  constructor(private readonly apiKeys: ApiKeysService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const [type, token] = request.headers.authorization?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) throw new UnauthorizedException('No key provided');
    request.posRestaurantId = await this.apiKeys.validatePosKey(token);
    return true;
  }
}
