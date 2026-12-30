/**
 * Canadian sales-tax rates for **restaurant prepared food**, by province.
 *
 * The platform owns this table so restaurants never pick a rate — they only
 * tell us whether they're registered to collect tax (`collectsTax`). The rate
 * is derived from the restaurant's province.
 *
 * Rates are the combined GST/HST(/PST/QST) that applies to restaurant meals.
 * This is intentionally a lean approximation good for single-province pickup:
 *
 *   KNOWN LIMITATIONS (deferred to Stripe Tax — see project_payment_split_seam):
 *   - Ontario rebates prepared food under $4 to 5% (the "take-out tax"); we
 *     apply the full 13% regardless of item price.
 *   - Alcohol is taxed differently in several provinces (e.g. BC PST on liquor);
 *     we treat everything as food.
 *   - BC/SK/MB PST treatment of specific items isn't modelled per-item.
 *
 * The big correctness wins — Ontario 13% and the Atlantic HST provinces — are
 * unambiguous and are exactly the cases a flat 5% under-collected.
 */
const RESTAURANT_FOOD_TAX_RATE_PERCENT: Record<string, number> = {
  AB: 5, // GST only
  BC: 5, // GST only — PST exempt on food for human consumption
  MB: 12, // 5 GST + 7 RST (RST applies to restaurant meals)
  NB: 15, // HST
  NL: 15, // HST
  NS: 14, // HST — dropped from 15% to 14% on 2025-04-01
  NT: 5, // GST only
  NU: 5, // GST only
  ON: 13, // HST
  PE: 15, // HST
  QC: 14.975, // 5 GST + 9.975 QST
  SK: 11, // 5 GST + 6 PST (PST applies to restaurant meals)
  YT: 5, // GST only
};

/** GST is federal and always applies — the safe fallback for unknown input. */
const GST_ONLY_PERCENT = 5;

const PROVINCE_NAME_TO_CODE: Record<string, string> = {
  alberta: 'AB',
  'british columbia': 'BC',
  manitoba: 'MB',
  'new brunswick': 'NB',
  'newfoundland and labrador': 'NL',
  newfoundland: 'NL',
  'nova scotia': 'NS',
  'northwest territories': 'NT',
  nunavut: 'NU',
  ontario: 'ON',
  'prince edward island': 'PE',
  quebec: 'QC',
  québec: 'QC',
  saskatchewan: 'SK',
  yukon: 'YT',
};

/** Normalize a province string (code or full name, any case) to a 2-letter code. */
function normalizeProvince(province: string): string {
  const trimmed = province.trim();
  if (trimmed.length === 2) return trimmed.toUpperCase();
  return PROVINCE_NAME_TO_CODE[trimmed.toLowerCase()] ?? trimmed.toUpperCase();
}

/**
 * The tax rate (as a percent, e.g. 13 or 14.975) to apply for a restaurant.
 * Returns 0 when the restaurant isn't registered to collect tax. Unknown
 * provinces fall back to GST-only (5%) so we never crash or charge zero on a
 * malformed value.
 */
export function taxRateForRestaurant(restaurant: { province: string; collectsTax: boolean }): number {
  if (!restaurant.collectsTax) return 0;
  const code = normalizeProvince(restaurant.province);
  return RESTAURANT_FOOD_TAX_RATE_PERCENT[code] ?? GST_ONLY_PERCENT;
}

/**
 * Tax owed (in cents) on a subtotal, given a rate percent. Half a cent goes up.
 * The rate (up to 3 decimals) is made whole first, so 14.975 can't lose half a cent.
 */
export function computeTaxInCents(subtotalInCents: number, ratePercent: number): number {
  return Math.round((subtotalInCents * Math.round(ratePercent * 1000)) / 100_000);
}

/**
 * Local midnight (the start of "today") for a given IANA timezone, returned
 * as a UTC Date for use in DB queries. Uses Intl.DateTimeFormat — no
 * dependency on Luxon/date-fns-tz.
 */
export function todayStartInTimezone(timezone: string, now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  // Walk back from "now in tz" to local midnight by subtracting the local
  // hour/min/sec from the current UTC instant.
  const hours = parseInt(get('hour'), 10);
  const minutes = parseInt(get('minute'), 10);
  const seconds = parseInt(get('second'), 10);
  const msSinceLocalMidnight = ((hours * 60 + minutes) * 60 + seconds) * 1000;
  return new Date(now.getTime() - msSinceLocalMidnight);
}
