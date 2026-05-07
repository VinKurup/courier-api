import { Injectable, Logger } from '@nestjs/common';

/**
 * Thin wrapper around the Cloudflare for SaaS Custom Hostnames API.
 *
 * Required env:
 *   CF_ZONE_ID            — the zone ID for the SaaS provider domain (runyourtable.com)
 *   CF_API_TOKEN          — token with Zone:SSL and Certificates:Edit on that zone
 *   CF_FALLBACK_HOSTNAME  — what restaurants CNAME their domain to (e.g. cname.runyourtable.com)
 *
 * If the env vars are missing the service degrades to "not configured" and
 * surfaces a clear error — useful for staging the code before the platform
 * side is wired up.
 */
@Injectable()
export class CustomDomainService {
  private readonly logger = new Logger(CustomDomainService.name);

  private readonly zoneId = process.env.CF_ZONE_ID ?? '';
  private readonly apiToken = process.env.CF_API_TOKEN ?? '';
  private readonly fallbackHostname = process.env.CF_FALLBACK_HOSTNAME ?? '';

  isConfigured(): boolean {
    return Boolean(this.zoneId && this.apiToken && this.fallbackHostname);
  }

  /** What the restaurant's DNS provider should CNAME their domain to. */
  cnameTarget(): string {
    return this.fallbackHostname;
  }

  /**
   * Register a new Custom Hostname. CF handles SSL provisioning; we just hold
   * onto the returned hostname ID for status checks + later cleanup.
   */
  async register(hostname: string): Promise<RegisterResult> {
    this.assertConfigured();
    const res = await this.cf('POST', `/zones/${this.zoneId}/custom_hostnames`, {
      hostname,
      ssl: {
        method: 'http',
        type: 'dv',
        settings: { min_tls_version: '1.2' },
      },
    });
    return {
      cfHostnameId: res.result.id as string,
      status: this.normalizeStatus(res.result),
      cnameTarget: this.fallbackHostname,
    };
  }

  /**
   * Poll the current status. Surfaces the cert lifecycle phase so the UI can
   * show "DNS not propagated yet / Issuing certificate / Live."
   */
  async getStatus(cfHostnameId: string): Promise<DomainStatus> {
    this.assertConfigured();
    const res = await this.cf(
      'GET',
      `/zones/${this.zoneId}/custom_hostnames/${cfHostnameId}`,
    );
    return this.normalizeStatus(res.result);
  }

  async unregister(cfHostnameId: string): Promise<void> {
    this.assertConfigured();
    await this.cf('DELETE', `/zones/${this.zoneId}/custom_hostnames/${cfHostnameId}`);
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private assertConfigured() {
    if (!this.isConfigured()) {
      throw new Error(
        'Cloudflare for SaaS is not configured. Set CF_ZONE_ID, CF_API_TOKEN, CF_FALLBACK_HOSTNAME.',
      );
    }
  }

  private async cf(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<CfEnvelope> {
    const url = `https://api.cloudflare.com/client/v4${path}`;
    const init: RequestInit = {
      method,
      headers: {
        authorization: `Bearer ${this.apiToken}`,
        'content-type': 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetch(url, init);
    const json = (await res.json()) as CfEnvelope;
    if (!res.ok || !json.success) {
      const errs = (json.errors ?? []).map((e) => `${e.code}: ${e.message}`).join('; ');
      this.logger.warn(`CF ${method} ${path} failed: ${res.status} ${errs}`);
      throw new Error(`Cloudflare API error: ${errs || res.statusText}`);
    }
    return json;
  }

  /**
   * Map CF's verbose state into our four-state UI surface. CF's exact field
   * names: `status` (the hostname-level state) and `ssl.status` (cert state).
   */
  private normalizeStatus(result: CfHostnameResult): DomainStatus {
    const sslStatus = result.ssl?.status ?? '';
    const hostStatus = result.status ?? '';
    let phase: DomainStatusPhase = 'pending_dns';
    if (sslStatus === 'active' && hostStatus === 'active') phase = 'active';
    else if (sslStatus === 'pending_validation' || hostStatus === 'pending') phase = 'pending_dns';
    else if (sslStatus === 'pending_issuance' || sslStatus === 'pending_deployment') phase = 'pending_ssl';
    else if (sslStatus === 'expired' || sslStatus.includes('error') || hostStatus.includes('error')) {
      phase = 'error';
    }

    return {
      phase,
      cfHostnameId: result.id,
      hostname: result.hostname,
      cfRawStatus: hostStatus,
      cfRawSslStatus: sslStatus,
      verificationErrors: result.verification_errors,
    };
  }
}

// ─── Types ──────────────────────────────────────────────────────────────────

export type DomainStatusPhase = 'pending_dns' | 'pending_ssl' | 'active' | 'error';

export interface DomainStatus {
  phase: DomainStatusPhase;
  cfHostnameId: string;
  hostname: string;
  cfRawStatus: string;
  cfRawSslStatus: string;
  verificationErrors?: string[];
}

export interface RegisterResult {
  cfHostnameId: string;
  status: DomainStatus;
  cnameTarget: string;
}

interface CfEnvelope {
  success: boolean;
  errors?: Array<{ code: number; message: string }>;
  result: CfHostnameResult;
}

interface CfHostnameResult {
  id: string;
  hostname: string;
  status?: string;
  ssl?: { status?: string };
  verification_errors?: string[];
}
