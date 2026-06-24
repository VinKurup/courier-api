import { parsePhoneNumberFromString } from 'libphonenumber-js';

/**
 * Normalize a free-text phone to E.164 (e.g. +15551234567). Assumes Canada/US
 * (NANP, +1) when no country code is present — they share the +1 calling code,
 * so 'CA' parses both. Returns null if the input can't be parsed to a possible
 * number (caller then skips SMS; email still goes).
 *
 * Note: uses isPossible() rather than isValid() because libphonenumber-js marks
 * 555-NXX-XXXX numbers as invalid (they're NANP test/unassigned blocks) but they
 * are structurally possible and may appear as real checkout inputs.
 */
export function toE164(raw: string): string | null {
  if (!raw) return null;
  const parsed = parsePhoneNumberFromString(raw.trim(), 'CA');
  return parsed && parsed.isPossible() ? parsed.number : null;
}

/**
 * Candidate stored-phone formats for an E.164 number, used to match an inbound
 * STOP/START against the free-text `Customer.phone` column (SQL can't normalize
 * in a WHERE clause). Covers the common North American variants. A phone stored
 * in an exotic format won't match — but Twilio still blocks them at the carrier,
 * so they stop receiving texts regardless.
 */
export function phoneMatchVariants(e164: string): string[] {
  if (!e164) return [];
  const digits = e164.replace(/\D/g, '');
  const variants = new Set<string>([e164, digits]);
  if (digits.length === 11 && digits.startsWith('1')) {
    const ten = digits.slice(1);
    variants.add(ten);
    variants.add(`+1${ten}`);
    variants.add(`1${ten}`);
  } else if (digits.length === 10) {
    variants.add(`+1${digits}`);
    variants.add(`1${digits}`);
  }
  return [...variants];
}
