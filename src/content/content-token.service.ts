import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';

type TokenPurpose = 'webhook' | 'upload';

function base64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64urlDecode(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * HMAC-signed, stateless tokens of the form `<payload>.<sig>` where payload is
 * base64url(`<purpose>:<id>:<expEpochSeconds|0>`). Same discipline as the
 * newsletter unsubscribe token: raw ids never appear in URLs, comparison is
 * timing-safe, and verification is purpose-bound so a webhook token can never
 * open an upload page.
 */
@Injectable()
export class ContentTokenService {
  private readonly logger = new Logger(ContentTokenService.name);
  private readonly secret = process.env.APP_CONTENT_SECRET ?? '';

  constructor() {
    if (!this.secret) {
      this.logger.warn('APP_CONTENT_SECRET not set — content tokens will not verify.');
    }
  }

  sign(purpose: TokenPurpose, id: string, opts: { expiresInSeconds?: number } = {}): string {
    const exp = opts.expiresInSeconds ? Math.floor(Date.now() / 1000) + opts.expiresInSeconds : 0;
    const payload = `${purpose}:${id}:${exp}`;
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest();
    return `${base64url(Buffer.from(payload, 'utf8'))}.${base64url(sig)}`;
  }

  verify(purpose: TokenPurpose, token: string): string | null {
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

    const [tokenPurpose, id, expStr] = payload.split(':');
    if (tokenPurpose !== purpose || !id) return null;
    const exp = Number(expStr);
    if (exp !== 0 && (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000))) return null;
    return id;
  }
}
