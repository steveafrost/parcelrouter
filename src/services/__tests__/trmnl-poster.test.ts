import { postTrmnlEvents, TrmnlEvent } from '../trmnl-poster';

const event: TrmnlEvent = {
  merchant: 'Chewy',
  phrase: 'shipped',
  carrier: 'UPS',
  tracking: '1Z999AA10123456784',
  at: 1764590400,
};

describe('postTrmnlEvents', () => {
  const originalFetch = global.fetch;
  const env = { ...process.env };

  beforeEach(() => {
    process.env.TRMNL_WEBHOOK_UUID = 'test-uuid';
    process.env.TRMNL_POSTING_ENABLED = 'true';
    delete process.env.TRMNL_WEBHOOK_BASE;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  test('posts events as a TRMNL stream update', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, headers: new Headers() });
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(postTrmnlEvents([event])).resolves.toEqual({ ok: true, httpStatus: 200 });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://trmnl.com/api/custom_plugins/test-uuid');
    expect(JSON.parse(init.body)).toEqual({
      merge_variables: { events: [event] },
      merge_strategy: 'stream',
      stream_limit: 20,
    });
  });

  test('reports a missing webhook as a retryable configuration error', async () => {
    delete process.env.TRMNL_WEBHOOK_UUID;
    await expect(postTrmnlEvents([event])).resolves.toMatchObject({
      ok: false,
      error: 'webhook_not_configured',
      disposition: 'retry',
    });
  });

  test('honours TRMNL_POSTING_ENABLED=false without calling the network', async () => {
    process.env.TRMNL_POSTING_ENABLED = 'false';
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    await expect(postTrmnlEvents([event])).resolves.toMatchObject({
      ok: false,
      error: 'posting_disabled',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('reads Retry-After on a 429 and backs off', async () => {
    const headers = new Headers({ 'retry-after': '120' });
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 429, headers }) as unknown as typeof fetch;

    await expect(postTrmnlEvents([event])).resolves.toMatchObject({
      ok: false,
      httpStatus: 429,
      rateLimited: true,
      disposition: 'retry',
      retryAfterMs: 120_000,
    });
  });

  test('treats a 5xx as an uncertain send, not a clean failure', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      headers: new Headers(),
    }) as unknown as typeof fetch;

    await expect(postTrmnlEvents([event])).resolves.toMatchObject({
      ok: false,
      httpStatus: 503,
      disposition: 'uncertain',
    });
  });

  test('rejects an oversized batch locally', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const huge = { ...event, merchant: 'x'.repeat(3000) };

    await expect(postTrmnlEvents([huge])).resolves.toMatchObject({
      ok: false,
      error: 'payload_too_large',
      disposition: 'blocked',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
