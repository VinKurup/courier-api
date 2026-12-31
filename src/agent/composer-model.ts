/**
 * Cheap, fast model for magic composers (promo, loyalty, coupon) and the
 * promo agent. Schema-translation work doesn't need a frontier model, and
 * we don't want to bill operators Sonnet rates for "make a 20% off coupon."
 */
export const COMPOSER_MODEL = 'anthropic/claude-haiku-5.5';

/** Thinking counts against max_tokens, and a cut-off answer isn't valid JSON. */
export const COMPOSER_REASONING = { effort: 'none' };

/**
 * Multi-turn tool-calling model for the agentic engines (menu, storefront).
 * Sonnet — not for "intensity" but for tool-calling reliability (small models
 * drop tool calls / hallucinate args), and staged change-sets make the menu
 * agent's job harder. Pinned to a concrete version (not a floating "latest"
 * alias) so tool-calling behavior can't shift without a deliberate bump.
 */
export const AGENT_MODEL = 'anthropic/claude-sonnet-4.6';

/**
 * Newsletter copy is prose / brand-voice work, not schema translation, and has
 * no "confirm card catches the error" net for mediocre output — so it doesn't
 * belong in the cheap COMPOSER_MODEL bucket. Haiku 4.5 is strong at controllable
 * English tone; newsletter sends are infrequent, so the per-call cost is
 * negligible at pilot volume. (Spec item b — promoted out of the cheap bucket.)
 */
export const NEWSLETTER_MODEL = 'anthropic/claude-haiku-4.5';

/**
 * Server-authoritative model selection. The model is a property of the agent
 * type, never the client request — same posture as server-owned tax rates and
 * refund logic. Closes the cost/abuse vector of trusting dto.model.
 */
export function modelForAgentType(agentType: 'storefront' | 'promo' | 'menu'): string {
  switch (agentType) {
    case 'menu':
    case 'storefront':
      return AGENT_MODEL;
    case 'promo':
      return COMPOSER_MODEL;
  }
}

/**
 * Editorial brain for the content engine. Single-shot but judgment-dense:
 * one call juggles anti-repetition, never-post rules, library inventory, and
 * local relevance — and its taste is the product. Cron-triggered (latency
 * irrelevant) at ~2 calls/week/restaurant, so the Sonnet-vs-Haiku delta is
 * noise. Downgrade path: replay ContentDecision context bundles through a
 * cheaper model and diff acceptance rates — an eval, not a guess.
 */
export const EDITORIAL_MODEL = 'anthropic/claude-sonnet-4.6';

/** OpenRouter web-search plugin suffix; gives the editorial call live local color. */
export const EDITORIAL_WEB_SEARCH_SUFFIX = ':online';
