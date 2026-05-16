/**
 * Time-of-day availability check for a MenuCategory.
 *
 * A category's window is set in the restaurant's local timezone as two
 * "HH:MM" strings. Both null means always available. If `availableFrom`
 * is greater than `availableTo`, the window wraps midnight (e.g. a
 * late-night menu from "23:00" to "03:00").
 *
 * Used by the customer storefront filter and the dashboard "Hidden now"
 * badge. Pure — no I/O, no clock side-effects (caller can inject `now`).
 */

export interface CategoryAvailability {
  availableFrom: string | null;
  availableTo: string | null;
  isActive: boolean;
}

export function isCategoryAvailableNow(
  category: CategoryAvailability,
  restaurantTimezone: string,
  now: Date = new Date(),
): boolean {
  if (!category.isActive) return false;
  if (!category.availableFrom || !category.availableTo) return true;
  const hhmm = currentHhmmInTimezone(now, restaurantTimezone);
  const { availableFrom: from, availableTo: to } = category;
  return from <= to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to;
}

function currentHhmmInTimezone(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  // Intl returns "24" for midnight in some locales when hour12: false; normalize.
  return `${hour === '24' ? '00' : hour}:${minute}`;
}

const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Validates a paired (availableFrom, availableTo) input. Both null = OK
 * (always available). Both set with valid HH:MM = OK. Anything else throws.
 * Caller decides where to raise — MCP layer wraps as a user-facing error.
 */
export function validateAvailabilityWindow(
  availableFrom: string | null | undefined,
  availableTo: string | null | undefined,
): { availableFrom: string | null; availableTo: string | null } {
  const fromSet = availableFrom !== null && availableFrom !== undefined && availableFrom !== '';
  const toSet = availableTo !== null && availableTo !== undefined && availableTo !== '';
  if (!fromSet && !toSet) return { availableFrom: null, availableTo: null };
  if (fromSet !== toSet) {
    throw new Error('availableFrom and availableTo must both be set or both null.');
  }
  if (!HHMM_PATTERN.test(availableFrom!) || !HHMM_PATTERN.test(availableTo!)) {
    throw new Error('availableFrom and availableTo must be "HH:MM" 24-hour (e.g. "23:00").');
  }
  if (availableFrom === availableTo) {
    throw new Error('availableFrom and availableTo cannot be equal (would mean a zero-length window).');
  }
  return { availableFrom: availableFrom!, availableTo: availableTo! };
}
