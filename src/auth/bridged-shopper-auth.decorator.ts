import { SetMetadata } from '@nestjs/common';

export const IS_BRIDGED_SHOPPER_AUTH_KEY = 'isBridgedShopperAuth';

/**
 * Marks a route as authenticated against the cookie-based bridge session
 * (issued after handoff redeem). The guard validates `rt_shopper_session`,
 * verifies the request Origin matches the session's bound tenant origin,
 * and populates `request.shopper = { id, organizationId }`.
 */
export const BridgedShopperAuth = () => SetMetadata(IS_BRIDGED_SHOPPER_AUTH_KEY, true);

/** Cookie name used by the shopper bridge session. */
export const SHOPPER_SESSION_COOKIE = 'rt_shopper_session';
