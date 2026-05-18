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
   * `{ session: null }` if the visitor isn't signed in. Used by tenant
   * pages on load to rehydrate state (csrfToken, identity) without
   * re-redeeming a handoff.
   *
   * "Not signed in" is a normal state for an anonymous visitor — we return
   * 200 with a null session rather than 401 so it doesn't show up as an
   * error in devtools on every fresh page load. 401 is reserved for the
   * legitimate security case (cookie present but origin mismatch).
   */
  @Get('session')
  @Public()
  async getSession(
    @Req() req: Request,
  ): Promise<{ session: { csrfToken: string; shopperId: string; organizationId: string } | null }> {
    const sessionId = readCookie(req.headers.cookie, SHOPPER_SESSION_COOKIE);
    if (!sessionId) {
      return { session: null };
    }
    const session = await this.bridge.getSession(sessionId);
    if (!session) {
      return { session: null };
    }
    const origin = req.headers.origin;
    if (origin && origin !== session.tenantOrigin) {
      throw new UnauthorizedException('Origin mismatch');
    }
    return {
      session: {
        csrfToken: session.csrfToken,
        shopperId: session.shopperId,
        organizationId: session.organizationId,
      },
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
  // In prod, *.runyourtable.com subdomains are same-site under the
  // registrable runyourtable.com, so SameSite=Lax + Domain=.runyourtable.com
  // is enough.
  // In dev with *.localhost subdomains, each subdomain is treated as its own
  // site under the Public Suffix List, so Lax blocks the cookie on cross-
  // subdomain XHRs from saigon-taste.localhost -> localhost:4000. We use
  // SameSite=None instead; localhost is exempt from the Secure requirement
  // so it works over http. CSRF protection still comes from our X-CSRF-Token
  // double-submit (see BridgedShopperAuthGuard), not from SameSite.
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: (isProd ? 'lax' : 'none') as 'lax' | 'none',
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
