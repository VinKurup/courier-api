/**
 * Every model we use, with its price in dollars per million tokens when we chose
 * it. Models are pinned to a version, so their behaviour can't change without us.
 * scripts/check-models.mjs checks this list against OpenRouter every day.
 */
export const MODEL_PRICES = {
  'openai/gpt-6-luna': { prompt: 0.1, completion: 0.5 },
  'openai/gpt-6.2-sol': { prompt: 2, completion: 10 },
  'anthropic/claude-haiku-5.5': { prompt: 0.1, completion: 0.5 },
  'anthropic/claude-haiku-4.5': { prompt: 1, completion: 5 },
  'anthropic/claude-sonnet-4.6': { prompt: 3, completion: 15 },
};
type Model = keyof typeof MODEL_PRICES;

/**
 * Model settings for an OpenRouter request. The backup, from another company,
 * answers when the first model is removed, down or too expensive. A provider that
 * asks more than twice the listed price is never used.
 */
export function withBackup(model: Model, backup: Model) {
  const highest = (kind: 'prompt' | 'completion') => Math.max(MODEL_PRICES[model][kind], MODEL_PRICES[backup][kind]);
  return {
    models: [model, backup] as string[],
    provider: { max_price: { prompt: 2 * highest('prompt'), completion: 2 * highest('completion') } },
  };
}

const CHEAP = withBackup('openai/gpt-6-luna', 'anthropic/claude-haiku-5.5');

/**
 * Cheap, fast models for the magic composers (promo, loyalty, reservations,
 * hours). Schema-translation work doesn't need a frontier model, and we don't
 * want to bill operators Sonnet rates for "make a 20% off coupon."
 *
 * No thinking: it counts against max_tokens, and a cut-off answer isn't valid JSON.
 */
export const COMPOSER_REQUEST = { ...CHEAP, reasoning: { effort: 'none' } };

/**
 * For the agentic engines (menu, storefront), menu and website ingestion, and the
 * content engine's editorial call. Sonnet — not for "intensity" but for
 * tool-calling reliability (small models drop tool calls / hallucinate args), and
 * because the editorial call's taste is the product.
 */
export const CAPABLE_REQUEST = withBackup('anthropic/claude-sonnet-4.6', 'openai/gpt-6.2-sol');

/**
 * Newsletter copy is prose / brand-voice work, not schema translation, and has
 * no "confirm card catches the error" net for mediocre output — so it doesn't
 * belong in the cheap bucket. Haiku 4.5 is strong at controllable English tone;
 * newsletter sends are infrequent, so the per-call cost is negligible.
 */
export const NEWSLETTER_REQUEST = withBackup('anthropic/claude-haiku-4.5', 'openai/gpt-6-luna');

/**
 * Server-authoritative model selection. The model is a property of the agent
 * type, never the client request — same posture as server-owned tax rates and
 * refund logic. Closes the cost/abuse vector of trusting dto.model.
 */
export function modelRequestForAgentType(agentType: 'storefront' | 'promo' | 'menu') {
  return agentType === 'promo' ? CHEAP : CAPABLE_REQUEST;
}

/** OpenRouter web-search plugin suffix; gives the editorial call live local color. */
export const EDITORIAL_WEB_SEARCH_SUFFIX = ':online';
