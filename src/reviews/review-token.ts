import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stateless, signed order-review token for the receipt QR. Payload is
 * `orderId.expiresAt`, HMAC-SHA256 signed. It is a PRE-FILL HINT ONLY — never a
 * credential. Verification yields an orderId to pre-select; ownership is always
 * re-checked at submit time against the signed-in customer.
 *
 * Unit contract: `now` is epoch milliseconds (Date.now()); `ttlSeconds` is
 * seconds; expiry is stored as epoch ms (now + ttlSeconds * 1000).
 */
function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function signOrderToken(
  orderId: string,
  secret: string,
  opts: { now: number; ttlSeconds: number },
): string {
  const expiresAt = opts.now + opts.ttlSeconds * 1000;
  const payload = `${orderId}.${expiresAt}`;
  const sig = b64url(createHmac('sha256', secret).update(payload).digest());
  return `${b64url(Buffer.from(payload))}.${sig}`;
}

export function verifyOrderToken(token: string, secret: string, opts: { now: number }): string | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  let payload: string;
  try {
    payload = Buffer.from(payloadB64, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const expected = b64url(createHmac('sha256', secret).update(payload).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  const dot = payload.lastIndexOf('.');
  if (dot === -1) return null;
  const orderId = payload.slice(0, dot);
  const expiresAt = Number(payload.slice(dot + 1));
  if (!Number.isFinite(expiresAt) || opts.now > expiresAt) return null;
  return orderId;
}
