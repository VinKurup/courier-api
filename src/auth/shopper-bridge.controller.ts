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

    res.cookie(SHOPPER_SESSION_COOKIE, sessionId, cookieOptions(originatingHost(req)));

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
    res.clearCookie(SHOPPER_SESSION_COOKIE, cookieOptions(originatingHost(req)));
  }
}

/**
 * The hostname of the SPA the request originated from.
 *
 * On a platform subdomain, the SPA call to api.runyourtable.com is cross-
 * origin and the browser sets the Origin header (e.g.
 * `https://saigon-taste.runyourtable.com`).
 *
 * On a custom domain, the SPA calls `/api/*` same-origin and the rt-storefront-
 * edge worker proxies it to the API, forwarding the tenant host in
 * `X-Forwarded-Host`. With Express `trust proxy` on (main.ts), that surfaces
 * via `req.hostname`. No Origin header in this path because it's same-origin.
 */
function originatingHost(req: Request): string | undefined {
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(origin).hostname;
    } catch {
      // Malformed Origin — fall through to req.hostname.
    }
  }
  return req.hostname;
}

export function cookieOptions(originHost: string | undefined) {
  const baseDomain = process.env.STOREFRONT_BASE_DOMAIN ?? 'runyourtable.com';
  const isProd = process.env.NODE_ENV === 'production';
  const isPlatformHost = !!originHost && (originHost === baseDomain || originHost.endsWith(`.${baseDomain}`));
  const isLocalhost = !!originHost && (originHost === 'localhost' || originHost.endsWith('.localhost'));
  // In prod on a platform subdomain (saigon-taste.runyourtable.com): scope the
  // cookie to .runyourtable.com so the SPA and api.runyourtable.com share it.
  // In prod on a custom domain (theirrestaurant.com): host-only. The SPA's
  // /api/* calls are same-origin via the edge worker, so the cookie only needs
  // to live on the tenant host — and *can't* be .runyourtable.com anyway,
  // since browsers won't send a cookie scoped to a different registrable
  // domain.
  // In dev with *.localhost subdomains: each subdomain is its own site under
  // the Public Suffix List, so SameSite=Lax would block the cookie on cross-
  // subdomain XHRs — we use SameSite=None. Browsers REJECT a SameSite=None
  // cookie that isn't Secure, so it must be Secure even in dev; localhost is a
  // secure context, so Secure cookies are accepted (and sent) over http there.
  // CSRF protection still comes from the X-CSRF-Token double-submit, not
  // SameSite (see BridgedShopperAuthGuard).
  const sameSite: 'lax' | 'none' = isProd ? 'lax' : 'none';
  return {
    httpOnly: true,
    // SameSite=None requires Secure; Secure works over http on localhost.
    secure: isProd || (sameSite === 'none' && isLocalhost),
    sameSite,
    domain: isProd && isPlatformHost ? `.${baseDomain}` : undefined,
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
