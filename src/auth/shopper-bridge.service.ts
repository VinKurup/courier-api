import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { AuthService } from './auth.service';
import { StorefrontsService } from 'src/storefronts/storefronts.service';

const HANDOFF_TTL_MS = 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const HANDOFF_PREFIX = 'shopper_handoff:';
const SESSION_PREFIX = 'shopper_session:';
const SHOPPER_SESSIONS_PREFIX = 'shopper_sessions:';

export interface HandoffPayload {
  shopperId: string;
  tenantOrigin: string;
  organizationId: string;
  /** ISO8601 timestamp when the handoff was minted (for diagnostics). */
  mintedAt: string;
}

export interface BridgeSession {
  shopperId: string;
  tenantOrigin: string;
  organizationId: string;
  csrfToken: string;
  /** ISO8601 timestamp of session creation. */
  createdAt: string;
}

@Injectable()
export class ShopperBridgeService {
  private readonly logger = new Logger(ShopperBridgeService.name);

  constructor(
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly authService: AuthService,
    private readonly storefronts: StorefrontsService,
  ) {}

  /**
   * Mint a single-use handoff token for redirecting a freshly-authenticated
   * shopper from the primary auth domain to a tenant origin.
   *
   * Validates: (a) the Clerk shopper token, (b) that the requested tenant
   * origin maps to a known Storefront. Resolves the org so the redeem step
   * doesn't have to re-resolve.
   */
  async mintHandoff(clerkToken: string, tenantOrigin: string): Promise<string> {
    const { id: shopperId } = await this.authService.verifyShopperToken(clerkToken);

    const host = hostFromOrigin(tenantOrigin);
    if (!host) {
      throw new UnauthorizedException('Invalid tenant origin');
    }
    const resolved = await this.storefronts.findByHost(host).catch(() => null);
    if (!resolved) {
      throw new UnauthorizedException('Unknown tenant origin');
    }

    const token = randomBytes(32).toString('hex');
    const payload: HandoffPayload = {
      shopperId,
      tenantOrigin,
      organizationId: resolved.storefront.organizationId,
      mintedAt: new Date().toISOString(),
    };
    await this.cache.set(HANDOFF_PREFIX + token, payload, HANDOFF_TTL_MS);
    return token;
  }

  /**
   * Consume a handoff token and create a tenant-scoped session.
   *
   * The Origin header on the redeem request must match the tenant origin
   * baked into the handoff payload — this prevents a stolen handoff from
   * being redeemed at a different tenant.
   */
  async redeemHandoff(token: string, requestOrigin: string | undefined): Promise<{
    sessionId: string;
    session: BridgeSession;
  }> {
    const payload = await this.cache.get<HandoffPayload>(HANDOFF_PREFIX + token);
    if (!payload) {
      throw new UnauthorizedException('Handoff token invalid or expired');
    }
    // Single-use: delete immediately to prevent replay.
    await this.cache.del(HANDOFF_PREFIX + token);

    if (!requestOrigin || requestOrigin !== payload.tenantOrigin) {
      this.logger.warn(
        `Handoff origin mismatch: payload=${payload.tenantOrigin} actual=${requestOrigin}`,
      );
      throw new UnauthorizedException('Origin mismatch');
    }

    const sessionId = randomBytes(32).toString('hex');
    const session: BridgeSession = {
      shopperId: payload.shopperId,
      tenantOrigin: payload.tenantOrigin,
      organizationId: payload.organizationId,
      csrfToken: randomBytes(24).toString('hex'),
      createdAt: new Date().toISOString(),
    };

    await this.cache.set(SESSION_PREFIX + sessionId, session, SESSION_TTL_MS);
    await this.trackSessionForShopper(payload.shopperId, sessionId);

    return { sessionId, session };
  }

  /**
   * Look up a session by cookie value. Returns null if missing or expired.
   */
  async getSession(sessionId: string): Promise<BridgeSession | null> {
    if (!sessionId) return null;
    const session = await this.cache.get<BridgeSession>(SESSION_PREFIX + sessionId);
    return session ?? null;
  }

  /**
   * Explicit logout from a tenant origin: revoke this session only. The
   * shopper's Clerk session on the primary stays alive.
   */
  async revokeSession(sessionId: string): Promise<void> {
    const session = await this.getSession(sessionId);
    if (!session) return;
    await this.cache.del(SESSION_PREFIX + sessionId);
    await this.untrackSessionForShopper(session.shopperId, sessionId);
  }

  /**
   * Revoke all bridge sessions for a shopper. Triggered by Clerk
   * `session.ended` / `user.deleted` webhooks so logout on the primary
   * propagates to every tenant origin the shopper has active sessions at.
   */
  async revokeAllForShopper(shopperId: string): Promise<number> {
    const setKey = SHOPPER_SESSIONS_PREFIX + shopperId;
    const sessionIds = (await this.cache.get<string[]>(setKey)) ?? [];
    await Promise.all(sessionIds.map((id) => this.cache.del(SESSION_PREFIX + id)));
    await this.cache.del(setKey);
    return sessionIds.length;
  }

  private async trackSessionForShopper(shopperId: string, sessionId: string): Promise<void> {
    const setKey = SHOPPER_SESSIONS_PREFIX + shopperId;
    const existing = (await this.cache.get<string[]>(setKey)) ?? [];
    if (!existing.includes(sessionId)) {
      existing.push(sessionId);
      await this.cache.set(setKey, existing, SESSION_TTL_MS);
    }
  }

  private async untrackSessionForShopper(shopperId: string, sessionId: string): Promise<void> {
    const setKey = SHOPPER_SESSIONS_PREFIX + shopperId;
    const existing = (await this.cache.get<string[]>(setKey)) ?? [];
    const next = existing.filter((id) => id !== sessionId);
    if (next.length === 0) {
      await this.cache.del(setKey);
    } else {
      await this.cache.set(setKey, next, SESSION_TTL_MS);
    }
  }
}

function hostFromOrigin(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}
