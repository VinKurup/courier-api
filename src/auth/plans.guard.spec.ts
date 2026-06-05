import { ForbiddenException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { PlansGuard } from './plans.guard.js';
import { IS_SHOPPER_AUTH_KEY } from './shopper-auth.decorator.js';
import { IS_BRIDGED_SHOPPER_AUTH_KEY } from './bridged-shopper-auth.decorator.js';

function makeCtx(plan?: string): ExecutionContext {
  return {
    getHandler: () => () => {},
    getClass: () => class {},
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ plan }) }),
  } as unknown as ExecutionContext;
}

function reflectorWith(meta: Record<string, unknown>): Reflector {
  return { getAllAndOverride: (key: string) => meta[key] } as unknown as Reflector;
}

describe('PlansGuard — shopper route exemptions', () => {
  it('exempts @BridgedShopperAuth routes (shopper carries no operator plan)', () => {
    const guard = new PlansGuard(reflectorWith({ [IS_BRIDGED_SHOPPER_AUTH_KEY]: true }));
    expect(guard.canActivate(makeCtx(undefined))).toBe(true);
  });

  it('exempts @ShopperAuth routes (shopper carries no operator plan)', () => {
    const guard = new PlansGuard(reflectorWith({ [IS_SHOPPER_AUTH_KEY]: true }));
    expect(guard.canActivate(makeCtx(undefined))).toBe(true);
  });

  it('still 403s an operator route with no/free plan', () => {
    const guard = new PlansGuard(reflectorWith({}));
    expect(() => guard.canActivate(makeCtx(undefined))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(makeCtx('free'))).toThrow(ForbiddenException);
  });

  it('allows an operator route with an active plan', () => {
    const guard = new PlansGuard(reflectorWith({}));
    expect(guard.canActivate(makeCtx('pro'))).toBe(true);
  });
});
