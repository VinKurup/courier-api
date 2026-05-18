import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { ShopperBridgeService } from './shopper-bridge.service';
import { IS_BRIDGED_SHOPPER_AUTH_KEY, SHOPPER_SESSION_COOKIE } from './bridged-shopper-auth.decorator';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

@Injectable()
export class BridgedShopperAuthGuard implements CanActivate {
  constructor(
    private readonly bridge: ShopperBridgeService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isBridged = this.reflector.getAllAndOverride<boolean>(IS_BRIDGED_SHOPPER_AUTH_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!isBridged) return true;

    const request = context.switchToHttp().getRequest<Request>();
    const sessionId = readCookie(request.headers.cookie, SHOPPER_SESSION_COOKIE);
    if (!sessionId) {
      throw new UnauthorizedException('No bridge session');
    }

    const session = await this.bridge.getSession(sessionId);
    if (!session) {
      throw new UnauthorizedException('Bridge session expired');
    }

    // Origin binding: the session was minted for a specific tenant origin.
    // Refuse to authenticate a request coming from any other origin.
    const origin = request.headers.origin;
    if (origin && origin !== session.tenantOrigin) {
      throw new ForbiddenException('Origin mismatch');
    }

    // CSRF: state-changing methods require the double-submit token.
    if (UNSAFE_METHODS.has(request.method)) {
      const headerToken = request.headers['x-csrf-token'];
      if (typeof headerToken !== 'string' || headerToken !== session.csrfToken) {
        throw new ForbiddenException('CSRF token missing or invalid');
      }
    }

    request.shopper = { id: session.shopperId };
    request.bridgeSession = {
      shopperId: session.shopperId,
      organizationId: session.organizationId,
      tenantOrigin: session.tenantOrigin,
    };
    return true;
  }
}

/** Minimal Cookie header parser — avoids adding cookie-parser as a dep. */
function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}
