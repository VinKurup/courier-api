import { SetMetadata } from '@nestjs/common';

export const IS_SHOPPER_AUTH_KEY = 'isShopperAuth';

/**
 * Marks a route as authenticated against the shopper Clerk app.
 * The operator AuthGuard skips these routes; ShopperAuthGuard validates
 * the bearer token and populates `request.shopper`.
 */
export const ShopperAuth = () => SetMetadata(IS_SHOPPER_AUTH_KEY, true);
