import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Logger,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Public } from './public.decorator';
import { ShopperBridgeService } from './shopper-bridge.service';
import { SHOPPER_SESSION_COOKIE } from './bridged-shopper-auth.decorator';

const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

interface MintHandoffBody {
  /** The tenant origin the shopper is being handed off to. */
  tenantOrigin: string;
}

interface RedeemHandoffBody {
  token: string;
}

@Controller('shopper/bridge')
export class ShopperBridgeController {
  private readonly logger = new Logger(ShopperBridgeController.name);

  constructor(private readonly bridge: ShopperBridgeService) {}

  /**
   * Mint a single-use handoff token. Called from the primary auth domain
   * (customer.runyourtable.com) once the shopper has authenticated with
   * Clerk. The Clerk bearer token authenticates the caller.
   *
   * Public decorator skips the operator AuthGuard; we authenticate via the
   * Clerk shopper token inside the service.
   */
  @Post('handoff/mint')
  @Public()
  @HttpCode(200)
  async mintHandoff(
    @Body() body: MintHandoffBody,
    @Headers('authorization') authHeader: string | undefined,
  ): Promise<{ token: string; expiresInSeconds: number }> {
    if (!body?.tenantOrigin) {
      throw new BadRequestException('tenantOrigin is required');
    }
    const [type, token] = authHeader?.split(' ') ?? [];
    if (type !== 'Bearer' || !token) {
      throw new BadRequestException('Bearer Clerk token required');
    }
    const handoff = await this.bridge.mintHandoff(token, body.tenantOrigin);
    return { token: handoff, expiresInSeconds: 60 };
  }

  /**
   * Redeem a handoff token for a bridge session cookie. Called from the
   * tenant origin after redirect. The Origin header MUST match the tenant
   * origin baked into the handoff payload.
   *
   * Returns the CSRF token in the body — the page stores it (e.g. in memory
   * or sessionStorage) and sends it as `X-CSRF-Token` on state-changing
   * requests.
   */
  @Post('handoff/redeem')
  @Public()
  @HttpCode(200)
  async redeemHandoff(
    @Body() body: RedeemHandoffBody,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ csrfToken: string; shopperId: string; organizationId: string }> {
    if (!body?.token) {
      throw new BadRequestException('token is required');
    }
    const origin = req.headers.origin;
    const { sessionId, session } = await this.bridge.redeemHandoff(body.token, origin);

    res.cookie(SHOPPER_SESSION_COOKIE, sessionId, cookieOptions());

    return {
      csrfToken: session.csrfToken,
      shopperId: session.shopperId,
      organizationId: session.organizationId,
    };
  }

  /**
   * Return the current bridge session for the cookie on the request, or
   * 401 if there's no valid cookie. Used by tenant pages on load to
   * rehydrate state (csrfToken, identity) without re-redeeming a handoff.
   *
   * The Origin header must match the session's bound tenant origin —
   * prevents one tenant from reading another tenant's session if cookies
   * leak across hosts on the same registrable domain.
   */
  @Get('session')
  @Public()
  async getSession(
    @Req() req: Request,
  ): Promise<{ csrfToken: string; shopperId: string; organizationId: string }> {
    const sessionId = readCookie(req.headers.cookie, SHOPPER_SESSION_COOKIE);
    if (!sessionId) {
      throw new UnauthorizedException('No bridge session');
    }
    const session = await this.bridge.getSession(sessionId);
    if (!session) {
      throw new UnauthorizedException('Bridge session expired');
    }
    const origin = req.headers.origin;
    if (origin && origin !== session.tenantOrigin) {
      throw new UnauthorizedException('Origin mismatch');
    }
    return {
      csrfToken: session.csrfToken,
      shopperId: session.shopperId,
      organizationId: session.organizationId,
    };
  }

  /**
   * Tenant-origin logout: revoke just this bridge session. The shopper's
   * Clerk session on the primary stays alive — they can navigate back and
   * still be signed in there.
   */
  @Post('session/logout')
  @Public()
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    const sessionId = readCookie(req.headers.cookie, SHOPPER_SESSION_COOKIE);
    if (sessionId) {
      await this.bridge.revokeSession(sessionId);
    }
    res.clearCookie(SHOPPER_SESSION_COOKIE, cookieOptions());
  }
}

function cookieOptions() {
  const baseDomain = process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com';
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax' as const,
    // Setting Domain to the platform base means the cookie is sent on
    // requests to api.runyourtable.com from any *.runyourtable.com tenant
    // (same-site). Custom-domain tenants require a same-origin edge proxy
    // — see custom-domain.service.ts for provisioning.
    domain: isProd ? `.${baseDomain}` : undefined,
    path: '/',
    maxAge: SESSION_MAX_AGE_SECONDS * 1000,
  };
}

function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}
