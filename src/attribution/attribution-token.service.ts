import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';

export interface AttributionRef {
  organizationId: string;
  campaignKey: string;
  customerId: string;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

@Injectable()
export class AttributionTokenService {
  private readonly secret = process.env.ATTRIBUTION_TOKEN_SECRET ?? '';

  sign(ref: AttributionRef, opts: { expiresInSeconds: number }): string {
    // Fields are packed colon-delimited; a ':' in any field would make verify() mis-split and
    // silently reject. Fail loud at sign time instead of producing an un-verifiable token.
    if (ref.organizationId.includes(':') || ref.campaignKey.includes(':') || ref.customerId.includes(':')) {
      throw new Error('attribution token fields must not contain ":"');
    }
    const exp = Math.floor(Date.now() / 1000) + opts.expiresInSeconds;
    const payload = `attribution:${ref.organizationId}:${ref.campaignKey}:${ref.customerId}:${exp}`;
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest();
    return `${base64url(Buffer.from(payload, 'utf8'))}.${base64url(sig)}`;
  }

  verify(token: string): AttributionRef | null {
    if (!this.secret || !token) return null;
    const [payloadPart, sigPart] = token.split('.');
    if (!payloadPart || !sigPart) return null;
    let payload: string;
    let providedSig: Buffer;
    try {
      payload = base64urlDecode(payloadPart).toString('utf8');
      providedSig = base64urlDecode(sigPart);
    } catch {
      return null;
    }
    const expectedSig = crypto.createHmac('sha256', this.secret).update(payload).digest();
    if (providedSig.length !== expectedSig.length) return null;
    if (!crypto.timingSafeEqual(providedSig, expectedSig)) return null;

    const parts = payload.split(':');
    if (parts.length !== 5 || parts[0] !== 'attribution') return null;
    const [, organizationId, campaignKey, customerId, expStr] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;
    if (!organizationId || !campaignKey || !customerId) return null;
    return { organizationId, campaignKey, customerId };
  }
}
