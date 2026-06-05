import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { AuthGuard } from './auth.guard.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';
import { IS_SHOPPER_AUTH_KEY } from './shopper-auth.decorator.js';
import { IS_BRIDGED_SHOPPER_AUTH_KEY } from './bridged-shopper-auth.decorator.js';

function makeCtx(headers: Record<string, string> = {}): ExecutionContext {
  return {
    getHandler: () => () => {},
    getClass: () => class {},
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  } as unknown as ExecutionContext;
}

function reflectorWith(meta: Record<string, unknown>): Reflector {
  return { getAllAndOverride: (key: string) => meta[key] } as unknown as Reflector;
}

describe('AuthGuard — shopper route exemptions', () => {
  const authService = { authenticate: vi.fn() } as never;

  it('exempts @BridgedShopperAuth routes without an operator Bearer token', async () => {
    const guard = new AuthGuard(authService, reflectorWith({ [IS_BRIDGED_SHOPPER_AUTH_KEY]: true }));
    await expect(guard.canActivate(makeCtx())).resolves.toBe(true);
  });

  it('still exempts @ShopperAuth and @Public', async () => {
    const g1 = new AuthGuard(authService, reflectorWith({ [IS_SHOPPER_AUTH_KEY]: true }));
    await expect(g1.canActivate(makeCtx())).resolves.toBe(true);
    const g2 = new AuthGuard(authService, reflectorWith({ [IS_PUBLIC_KEY]: true }));
    await expect(g2.canActivate(makeCtx())).resolves.toBe(true);
  });

  it('still 401s a protected operator route with no token', async () => {
    const guard = new AuthGuard(authService, reflectorWith({}));
    await expect(guard.canActivate(makeCtx())).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
