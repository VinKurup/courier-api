import { createHash } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { verifyToken } from '@clerk/backend';
import { OperatorsService } from 'src/operators/operators.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import { ApiKeysService } from 'src/api-keys/api-keys.service';
import { BillingService } from 'src/billing/billing.service';
import { Organization, Operator } from 'src/generated/prisma/client';

export enum AuthMethod {
  ApiKey = 'api_key',
  ClerkJwt = 'clerk_jwt',
}

export interface AuthResult {
  user: Operator;
  organization: Organization;
  role: string;
  plan: string;
  authMethod: AuthMethod;
}

const AUTH_CACHE_TTL_MS = 60 * 1000;

@Injectable()
export class AuthService {
  constructor(
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly operatorsService: OperatorsService,
    private readonly organizationsService: OrganizationsService,
    private readonly apiKeysService: ApiKeysService,
    private readonly billingService: BillingService,
  ) {}

  async authenticate(token: string): Promise<AuthResult> {
    const cacheKey = `auth:${createHash('sha256').update(token).digest('hex')}`;

    try {
      const cached = await this.cache.get<AuthResult>(cacheKey);
      if (cached) {
        cached.user.updatedAt = new Date(cached.user.updatedAt);
        cached.user.createdAt = new Date(cached.user.createdAt);
        cached.organization.updatedAt = new Date(cached.organization.updatedAt);
        cached.organization.createdAt = new Date(cached.organization.createdAt);
        return cached;
      }
    } catch {
      // Redis unavailable — fall through
    }

    const result = token.startsWith('sk_')
      ? await this.authenticateWithApiKey(token)
      : await this.authenticateWithClerkJwt(token);

    this.cache.set(cacheKey, result, AUTH_CACHE_TTL_MS).catch(() => {});

    return result;
  }

  private async authenticateWithApiKey(token: string): Promise<AuthResult> {
    const apiKey = await this.apiKeysService.validate(token);
    const [org, plan] = await Promise.all([
      this.ensureOrganization(apiKey.organizationId),
      this.resolvePlan(apiKey.organizationId),
    ]);
    return {
      user: apiKey.createdBy,
      organization: org,
      role: 'org:admin',
      plan,
      authMethod: AuthMethod.ApiKey,
    };
  }

  private async authenticateWithClerkJwt(token: string): Promise<AuthResult> {
    let payload;
    try {
      payload = await verifyToken(token, {
        secretKey: process.env.CLERK_SECRET_KEY,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired session');
    }
    if (!payload) {
      throw new UnauthorizedException('Invalid session');
    }
    const orgClaim = payload.o as { id: string; rol: string } | undefined;
    if (!orgClaim?.id) {
      throw new UnauthorizedException('No active organization');
    }
    if (!orgClaim.rol) {
      throw new UnauthorizedException('No active role');
    }

    const [operator, org, plan] = await Promise.all([
      this.ensureOperator(payload.sub),
      this.ensureOrganization(orgClaim.id),
      this.resolvePlan(orgClaim.id),
    ]);

    return {
      user: operator,
      organization: org,
      role: `org:${orgClaim.rol}`,
      plan,
      authMethod: AuthMethod.ClerkJwt,
    };
  }

  private async ensureOperator(operatorId: string): Promise<Operator> {
    const operator = await this.operatorsService.findOne({ id: operatorId });
    if (operator) return operator;
    try {
      return await this.operatorsService.create({ id: operatorId });
    } catch {
      return (await this.operatorsService.findOne({ id: operatorId }))!;
    }
  }

  /**
   * Validate a JWT issued by the shopper Clerk app and return the Clerk user ID.
   * Distinct from operator auth: shoppers have no Postgres User row — Clerk is
   * the source of truth, and the ID is stored on `Customer.accountId`.
   */
  async verifyShopperToken(token: string): Promise<{ id: string }> {
    let payload;
    try {
      payload = await verifyToken(token, {
        secretKey: process.env.SHOPPER_CLERK_SECRET_KEY,
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired shopper session');
    }
    if (!payload?.sub) {
      throw new UnauthorizedException('Invalid shopper session');
    }
    return { id: payload.sub };
  }

  private async ensureOrganization(orgId: string): Promise<Organization> {
    const org = await this.organizationsService.findOne({ id: orgId });
    if (org) return org;
    try {
      return await this.organizationsService.create({ id: orgId });
    } catch {
      return (await this.organizationsService.findOne({ id: orgId }))!;
    }
  }

  private async resolvePlan(orgId: string): Promise<string> {
    return this.billingService.resolvePlan(orgId);
  }
}
