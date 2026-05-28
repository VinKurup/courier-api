/**
 * Cheap, fast model for magic composers (promo, loyalty, coupon) and the
 * promo agent. Schema-translation work doesn't need a frontier model, and
 * we don't want to bill operators Sonnet rates for "make a 20% off coupon."
 */
export const COMPOSER_MODEL = 'moonshotai/kimi-k2';
