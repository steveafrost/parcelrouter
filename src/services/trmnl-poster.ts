// Posts delivery-status events to the TRMNL Wallet Deliveries webhook using
// the stream strategy. TRMNL appends each event to its rolling list and the
// plugin markup reduces that list to one row per package.
//
// Rate-limit aware: TRMNL webhooks allow 12 posts/hour (30 on TRMNL+). The
// caller keeps a durable queue and spaces requests accordingly.

export interface TrmnlEvent {
  merchant: string;
  phrase: string;
  carrier: string;
  tracking: string;
  /** ISO calendar date (YYYY-MM-DD) when the sender states an expected
   *  arrival; separate from the current status phrase. */
  expected?: string;
  /** Epoch seconds when this event was sent. Lets the plugin age a row out
   *  without waiting for 20 newer events to evict it from the stream. */
  at: number;
}

const DEFAULT_BASE = 'https://trmnl.com/api/custom_plugins';

export function trmnlWebhookUrl(): string | null {
  const uuid = process.env.TRMNL_WEBHOOK_UUID?.trim();
  if (!uuid) return null;
  const base = process.env.TRMNL_WEBHOOK_BASE?.trim() || DEFAULT_BASE;
  return `${base}/${uuid}`;
}

export function trmnlPostingEnabled(): boolean {
  return (process.env.TRMNL_POSTING_ENABLED || 'true') !== 'false';
}

export interface PostResult {
  ok: boolean;
  httpStatus?: number;
  rateLimited?: boolean;
  error?: string;
  retryAfterMs?: number;
  disposition?: 'retry' | 'uncertain' | 'blocked';
}

export async function postTrmnlEvents(
  events: TrmnlEvent[],
  timeoutMs: number = 30_000,
): Promise<PostResult> {
  const url = trmnlWebhookUrl();
  if (!url) return { ok: false, error: 'webhook_not_configured', disposition: 'retry', retryAfterMs: 300_000 };
  if (!trmnlPostingEnabled()) return { ok: false, error: 'posting_disabled', disposition: 'retry', retryAfterMs: 300_000 };
  if (events.length === 0) return { ok: true };

  const body = {
    merge_variables: { events },
    merge_strategy: 'stream',
    stream_limit: 20,
  };
  // Preserve the existing stream contract; do not rely on undocumented
  // idempotency headers. An oversized request is rejected locally.
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') > 2000) {
    return { ok: false, error: 'payload_too_large', disposition: 'blocked' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (response.status === 429) {
      const header = response.headers.get('retry-after');
      const seconds = header && /^\d+$/.test(header) ? Number(header) * 1000 : NaN;
      const dateDelay = header ? Date.parse(header) - Date.now() : NaN;
      const retryAfterMs = Number.isFinite(seconds) ? seconds : Number.isFinite(dateDelay) ? dateDelay : 300_000;
      return {
        ok: false,
        httpStatus: 429,
        rateLimited: true,
        error: 'http_429',
        disposition: 'retry',
        retryAfterMs: Math.max(60_000, retryAfterMs),
      };
    }
    if (!response.ok) {
      return {
        ok: false,
        httpStatus: response.status,
        error: `http_${response.status}`,
        disposition: response.status >= 500 || response.status === 408 ? 'uncertain' : 'blocked',
      };
    }
    return { ok: true, httpStatus: response.status };
  } catch {
    // A lost response can follow an accepted stream append. A blind retry
    // would duplicate real delivery events, so mark it uncertain and keep it
    // for reconciliation instead of replaying it.
    return { ok: false, error: 'response_unknown', disposition: 'uncertain' };
  } finally {
    clearTimeout(timer);
  }
}
