import { signOrderToken, verifyOrderToken } from 'src/reviews/review-token';

/**
 * Signed "manage your reservation" token for the guest's emailed link. Unlike
 * the review token this IS a credential — holding it lets you change or cancel
 * the booking — so it uses its own secret and a purpose prefix, meaning a
 * review token can never verify here. Expires a day after the booking.
 */
const PREFIX = 'rsv:';
const GRACE_MS = 24 * 60 * 60 * 1000;

export function signReservationToken(reservationId: string, reservedAt: Date, secret: string, now = Date.now()): string {
  const ttlSeconds = Math.max(60, Math.ceil((reservedAt.getTime() + GRACE_MS - now) / 1000));
  return signOrderToken(`${PREFIX}${reservationId}`, secret, { now, ttlSeconds });
}

export function verifyReservationToken(token: string, secret: string, now = Date.now()): string | null {
  const id = verifyOrderToken(token, secret, { now });
  if (!id || !id.startsWith(PREFIX)) return null;
  return id.slice(PREFIX.length);
}
