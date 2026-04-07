/**
 * Live integration tests for X (Twitter) API v2 search endpoint.
 *
 * Isolates each layer so failures pinpoint the exact root cause:
 *   1. Env var loaded?
 *   2. Bearer token authenticates?
 *   3. Simple search query returns data?
 *   4. Cashtag seed query (node's actual query shape) works?
 *   5. Conjunction-required operator diagnostic
 *   6. list: operator diagnostic
 *
 * Run:  npx jest --config ./test/jest-e2e.json --testPathPatterns xcom-api
 *
 * For full node execution test (requires ESM support), run:
 *   npx tsx test/xcom-node-run.ts
 */
import { config } from 'dotenv';
import { resolve } from 'path';

// Load .env BEFORE anything reads process.env
config({ path: resolve(__dirname, '..', '.env') });

const API_BASE = 'https://api.x.com/2';
const TIMEOUT = 30_000;

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

function bearerToken(): string {
  return process.env.XCOM_BEARER_TOKEN ?? '';
}

function authHeaders() {
  return {
    Authorization: `Bearer ${bearerToken()}`,
    'Content-Type': 'application/json',
  };
}

interface SearchMeta {
  next_token?: string;
  result_count?: number;
  newest_id?: string;
  oldest_id?: string;
}

interface SearchBody {
  data?: Record<string, unknown>[];
  includes?: { users?: Record<string, unknown>[] };
  meta?: SearchMeta;
  errors?: {
    message?: string;
    detail?: string;
    title?: string;
    type?: string;
  }[];
  detail?: string;
  title?: string;
}

async function searchRecent(
  query: string,
  maxResults = 10,
  nextToken?: string,
): Promise<{ status: number; headers: Headers; body: SearchBody }> {
  const params = new URLSearchParams({
    query,
    max_results: String(maxResults),
    'tweet.fields': 'id,text,created_at,public_metrics,entities,author_id',
    expansions: 'author_id',
    'user.fields': 'id,username,name',
  });
  if (nextToken) params.set('next_token', nextToken);

  const url = `${API_BASE}/tweets/search/recent?${params}`;
  console.log(`    → GET ${url.slice(0, 120)}…`);

  const resp = await fetch(url, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(TIMEOUT),
  });

  const body = (await resp.json()) as SearchBody;
  return { status: resp.status, headers: resp.headers, body };
}

function formatError(body: SearchBody): string {
  if (body.errors && Array.isArray(body.errors)) {
    return body.errors.map((e) => e.detail || e.message || JSON.stringify(e)).join('\n    ');
  }
  if (body.detail) return String(body.detail);
  if (body.title) return `${body.title}: ${body.detail ?? JSON.stringify(body)}`;
  return JSON.stringify(body, null, 2);
}

function logRateLimits(headers: Headers) {
  console.log(`    rate-limit-remaining: ${headers.get('x-rate-limit-remaining')}`);
  console.log(`    rate-limit-limit:     ${headers.get('x-rate-limit-limit')}`);
  const reset = headers.get('x-rate-limit-reset');
  if (reset) {
    const epoch = parseInt(reset, 10);
    console.log(`    rate-limit-reset:     ${new Date(epoch * 1000).toISOString()}`);
  }
}

/* ------------------------------------------------------------------ */
/*  Tests                                                             */
/* ------------------------------------------------------------------ */

describe('X API — live integration', () => {
  // ---- Layer 1: Environment ----
  describe('1 · Environment', () => {
    it('XCOM_BEARER_TOKEN is loaded from .env', () => {
      const token = bearerToken();
      expect(token.length).toBeGreaterThan(0);
      console.log(`    ✓ XCOM_BEARER_TOKEN loaded (${token.length} chars, starts with "${token.slice(0, 20)}…")`);
    });
  });

  // ---- Layer 2: Authentication ----
  describe('2 · Authentication', () => {
    it(
      'bearer token authenticates against /2/tweets/search/recent',
      async () => {
        const { status, body, headers } = await searchRecent('hello', 10);

        console.log(`    status: ${status}`);
        logRateLimits(headers);

        if (status === 401) {
          console.error(`    ✗ AUTH FAILED — token is invalid or expired`);
          console.error(`    error: ${formatError(body)}`);
          throw new Error(`AUTH FAILED (401): ${formatError(body)}`);
        }
        if (status === 403) {
          console.error(`    ✗ ACCESS DENIED — API plan may not include search`);
          console.error(`    error: ${formatError(body)}`);
          throw new Error(`ACCESS DENIED (403): ${formatError(body)}`);
        }
        if (status !== 200) {
          console.error(`    ✗ Unexpected status: ${formatError(body)}`);
          throw new Error(`Unexpected ${status}: ${formatError(body)}`);
        }

        console.log(`    ✓ Auth OK`);
        expect(status).toBe(200);
      },
      TIMEOUT,
    );
  });

  // ---- Layer 3: Basic search ----
  describe('3 · Basic keyword search', () => {
    it(
      'returns tweets for a simple keyword',
      async () => {
        const { status, body, headers } = await searchRecent('stock market', 10);

        console.log(`    status: ${status}`);
        logRateLimits(headers);
        console.log(`    result_count: ${body.meta?.result_count}`);

        if (status !== 200) {
          throw new Error(`Unexpected ${status}:\n    ${formatError(body)}`);
        }

        const data = body.data ?? [];
        expect(data.length).toBeGreaterThan(0);
        console.log(`    ✓ Got ${data.length} tweets`);

        // Show first tweet as sample
        const first = data[0] as { id: string; text: string };
        console.log(`    sample: [${first.id}] "${first.text.slice(0, 80)}…"`);
      },
      TIMEOUT,
    );
  });

  // ---- Layer 4: Cashtag seed query (the actual query shape used by the node) ----
  describe('4 · Cashtag seed query (node query shape)', () => {
    it(
      '($AAPL OR $TSLA OR $NVDA) -is:retweet lang:en',
      async () => {
        const query = '($AAPL OR $TSLA OR $NVDA) -is:retweet lang:en';
        const { status, body, headers } = await searchRecent(query, 10);

        console.log(`    status: ${status}`);
        logRateLimits(headers);

        if (status === 400) {
          console.error(`    ✗ BAD REQUEST — query rejected by X API`);
          console.error(`    error: ${formatError(body)}`);
          throw new Error(`Query rejected (400): ${formatError(body)}`);
        }
        if (status !== 200) {
          throw new Error(`Unexpected ${status}:\n    ${formatError(body)}`);
        }

        const data = body.data ?? [];
        expect(data.length).toBeGreaterThan(0);

        // Count tweets that have cashtag entities
        const withCashtags = data.filter((t) => {
          const entities = t.entities as { cashtags?: { tag: string }[] } | undefined;
          return (entities?.cashtags?.length ?? 0) > 0;
        });

        // Collect unique cashtags discovered
        const allTags = new Set<string>();
        for (const t of data) {
          const entities = t.entities as { cashtags?: { tag: string }[] } | undefined;
          for (const ct of entities?.cashtags ?? []) {
            allTags.add(ct.tag.toUpperCase());
          }
        }

        console.log(`    ✓ Got ${data.length} tweets, ${withCashtags.length} have cashtag entities`);
        console.log(`    discovered tickers: ${[...allTags].join(', ')}`);
      },
      TIMEOUT,
    );

    it(
      'full stock seed query (15 tickers)',
      async () => {
        const seeds = [
          'AAPL',
          'TSLA',
          'NVDA',
          'MSFT',
          'SPY',
          'QQQ',
          'AMZN',
          'GOOG',
          'META',
          'AMD',
          'NFLX',
          'JPM',
          'V',
          'PLTR',
          'BA',
        ];
        const query = `(${seeds.map((t) => `$${t}`).join(' OR ')}) -is:retweet lang:en`;
        console.log(`    query length: ${query.length} chars (max 512)`);

        const { status, body, headers } = await searchRecent(query, 100);

        console.log(`    status: ${status}`);
        logRateLimits(headers);

        if (status !== 200) {
          console.error(`    ✗ error: ${formatError(body)}`);
          throw new Error(`Unexpected ${status}: ${formatError(body)}`);
        }

        const data = body.data ?? [];
        console.log(`    ✓ Got ${data.length} tweets`);
        console.log(`    next_token: ${body.meta?.next_token ? 'present' : 'none'}`);
      },
      TIMEOUT,
    );

    it(
      'paginates to a second page with same request shape (next_token)',
      async () => {
        const query = '($AAPL OR $TSLA OR $NVDA) -is:retweet lang:en';
        const first = await searchRecent(query, 10);

        console.log(`    page1 status: ${first.status}`);
        if (first.status !== 200) {
          throw new Error(`Page 1 unexpected ${first.status}: ${formatError(first.body)}`);
        }

        const token = first.body.meta?.next_token;
        if (!token) {
          console.log('    no next_token available; skipping page-2 assertion for current dataset');
          return;
        }

        const second = await searchRecent(query, 10, token);
        console.log(`    page2 status: ${second.status}`);
        if (second.status !== 200) {
          throw new Error(`Page 2 unexpected ${second.status}: ${formatError(second.body)}`);
        }

        console.log(`    ✓ Page 2 fetched ${second.body.data?.length ?? 0} tweets`);
      },
      TIMEOUT,
    );
  });

  // ---- Layer 5: Diagnostic — conjunction-required operators ----
  describe('5 · Diagnostics', () => {
    it(
      'DIAGNOSTIC: has:cashtags alone (conjunction-required — expect 400 or 200)',
      async () => {
        const query = 'has:cashtags -is:retweet lang:en';
        const { status, body } = await searchRecent(query, 10);

        console.log(`    query: "${query}"`);
        console.log(`    status: ${status}`);

        if (status === 400) {
          console.log(`    → Confirmed: conjunction-required operators alone are rejected`);
          console.log(`    error: ${formatError(body)}`);
        } else if (status === 200) {
          const data = body.data ?? [];
          console.log(`    → Accepted (${data.length} tweets) — rule not enforced on this tier`);
        } else {
          console.log(`    → Unexpected: ${formatError(body)}`);
        }

        // Diagnostic only — both outcomes are valid
        expect([200, 400]).toContain(status);
      },
      TIMEOUT,
    );

    it(
      'DIAGNOSTIC: list: operator with sample list ID',
      async () => {
        const query = 'list:1580669044065189888 lang:en';
        const { status, body } = await searchRecent(query, 10);

        console.log(`    query: "${query}"`);
        console.log(`    status: ${status}`);

        if (status === 200) {
          const data = body.data ?? [];
          console.log(`    → list: operator works (${data.length} tweets)`);
        } else {
          console.log(`    → list: operator issue: ${formatError(body)}`);
        }

        // Diagnostic only
        expect([200, 400]).toContain(status);
      },
      TIMEOUT,
    );

    it(
      'DIAGNOSTIC: max_results=10 minimum boundary',
      async () => {
        const params = new URLSearchParams({
          query: '$AAPL',
          max_results: '10',
          'tweet.fields': 'id,text',
        });

        const resp = await fetch(`${API_BASE}/tweets/search/recent?${params}`, {
          headers: authHeaders(),
          signal: AbortSignal.timeout(TIMEOUT),
        });
        const body = (await resp.json()) as SearchBody;

        console.log(`    max_results=10 → status ${resp.status}, count=${body.meta?.result_count}`);
        expect(resp.status).toBe(200);

        // Now test below minimum
        const params2 = new URLSearchParams({
          query: '$AAPL',
          max_results: '5',
          'tweet.fields': 'id,text',
        });

        const resp2 = await fetch(`${API_BASE}/tweets/search/recent?${params2}`, {
          headers: authHeaders(),
          signal: AbortSignal.timeout(TIMEOUT),
        });
        const body2 = (await resp2.json()) as SearchBody;

        console.log(`    max_results=5  → status ${resp2.status}`);
        if (resp2.status === 400) {
          console.log(`    → Confirmed: max_results < 10 is rejected`);
          console.log(`    error: ${formatError(body2)}`);
        } else {
          console.log(`    → Accepted (${body2.meta?.result_count} results)`);
        }
      },
      TIMEOUT,
    );
  });
});
