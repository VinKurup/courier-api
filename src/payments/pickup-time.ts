import { BadRequestException } from '@nestjs/common';
import type { IsOpenResult } from 'src/restaurants/restaurant-availability.service';

/** Platform default: ASAP pickup is quoted as ~20 min, and the earliest schedulable slot is now + 20. */
export const ASAP_PICKUP_MINUTES = 20;
/** Tolerance for the shopper's clock / time spent on the payment step. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Validate a customer-chosen pickup time. Undefined = ASAP (returns null).
 * A scheduled time must be later today: at least ASAP_PICKUP_MINUTES out (or
 * what the POS has set) and no later than today's close.
 */
export function validatePickupTime(scheduledFor: string | undefined, now: Date, open: IsOpenResult): Date | null {
  if (!scheduledFor) return null;
  const at = new Date(scheduledFor);
  if (Number.isNaN(at.getTime())) throw new BadRequestException('Pickup time is not a valid date');
  if (!open.isOpen || !open.closesAt) {
    throw new BadRequestException("We're closed right now, so pickup times aren't available");
  }
  const minMinutes = open.minPickupMinutes ?? ASAP_PICKUP_MINUTES;
  if (at.getTime() < now.getTime() + minMinutes * 60_000 - CLOCK_SKEW_MS) {
    throw new BadRequestException(`Pickup time must be at least ${minMinutes} minutes from now`);
  }
  if (at.getTime() > new Date(open.closesAt).getTime()) {
    throw new BadRequestException('Pickup time must be before we close today');
  }
  return at;
}
