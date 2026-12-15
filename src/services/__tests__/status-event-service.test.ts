import { closeDb, getDb, initDb } from '../../db/connection';
import { PackageRepository } from '../../db/repositories/package-repository';
import type { ParsedEmail } from '../../parser/email-parser';
import { isUsefulLabel, StatusEventService } from '../status-event-service';
import type { PostResult, TrmnlEvent } from '../trmnl-poster';

function email(overrides: Partial<ParsedEmail> = {}): ParsedEmail {
  return {
    messageId: '<message-1@example.com>',
    from: 'shipment@chewy.com',
    fromName: 'Chewy',
    subject: 'Chewy: Your order has shipped',
    body: 'Track your parcel 1Z999AA10123456784.',
    date: new Date('2026-12-01T12:00:00Z'),
    ...overrides,
  };
}

describe('StatusEventService', () => {
  let now: number;
  let sent: TrmnlEvent[][];
  let result: PostResult;

  beforeEach(() => {
    closeDb();
    initDb(':memory:');
    now = Date.parse('2026-12-01T12:05:00Z');
    sent = [];
    result = { ok: true };
  });

  afterEach(() => {
    closeDb();
  });

  function service(): StatusEventService {
    return new StatusEventService(
      new PackageRepository(getDb()),
      getDb(),
      async events => {
        sent.push(events);
        return result;
      },
      () => now,
    );
  }

  test('stores one delivery event per shipping email and posts it', async () => {
    const svc = service();

    await expect(svc.processEmails([email()])).resolves.toEqual(
      expect.objectContaining({ considered: 1, stored: 1 })
    );
    await expect(svc.postPendingEvents()).resolves.toBe(1);

    expect(sent).toHaveLength(1);
    expect(sent[0][0]).toEqual({
      merchant: 'Chewy',
      phrase: 'shipped',
      carrier: 'UPS',
      tracking: '1Z999AA10123456784',
      at: Math.floor(Date.parse('2026-12-01T12:00:00Z') / 1000),
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM status_events').get()).toEqual({ count: 1 });
  });

  test('does not store the same message twice', async () => {
    const svc = service();

    await svc.processEmails([email()]);
    await expect(svc.processEmails([email()])).resolves.toEqual(
      expect.objectContaining({ stored: 0, duplicates: 1 })
    );
    await svc.postPendingEvents();

    expect(sent.flat()).toHaveLength(1);
  });

  test('ignores email that carries neither tracking nor status', async () => {
    const svc = service();

    await expect(
      svc.processEmails([
        email({ messageId: '<news@example.com>', subject: 'Our winter sale', body: 'Shop now.' }),
      ])
    ).resolves.toEqual(expect.objectContaining({ stored: 0 }));
    await svc.postPendingEvents();

    expect(sent).toHaveLength(0);
  });

  test('uses the package retailer when the subject names no merchant', async () => {
    new PackageRepository(getDb()).create({
      trackingNumber: '1Z999AA10123456784',
      carrier: 'UPS',
      retailer: 'Target',
      productName: 'Ravensburger Magical Unicorns XXL Jigsaw Puzzle - 100pc',
    });
    const svc = service();

    await svc.processEmails([
      email({ subject: 'Your package has shipped', body: 'Track 1Z999AA10123456784.' }),
    ]);
    await svc.postPendingEvents();

    expect(sent[0][0].merchant).toBe('Target');
  });

  test('falls back to carrier and tracking tail, never the bare word Package', async () => {
    new PackageRepository(getDb()).create({
      trackingNumber: '1Z999AA10123456784',
      carrier: 'UPS',
      productName: 'MIME-Version: 1.0',
    });
    const svc = service();

    await svc.processEmails([
      email({ subject: 'Your package has shipped', body: 'Track 1Z999AA10123456784.' }),
    ]);
    await svc.postPendingEvents();

    expect(sent[0][0].merchant).toBe('UPS •6784');
    expect(sent[0][0].merchant).not.toBe('Package');
  });

  test('keeps a useful product title when there is no retailer', async () => {
    new PackageRepository(getDb()).create({
      trackingNumber: '1Z999AA10123456784',
      carrier: 'UPS',
      productName: 'Ravensburger Magical Unicorns XXL Jigsaw Puzzle - 100pc',
    });
    const svc = service();

    await svc.processEmails([
      email({ subject: 'Your package has shipped', body: 'Track 1Z999AA10123456784.' }),
    ]);
    await svc.postPendingEvents();

    expect(sent[0][0].merchant).toBe('Ravensburger Magical Unicorns XXL Jigsaw Puzzle - 100pc');
  });

  test('does not use a whole notification sentence as the row title', async () => {
    new PackageRepository(getDb()).create({
      trackingNumber: '1ZC6J5620325108524',
      carrier: 'UPS',
      productName: 'A shipment from order us807383700605009920 is on the way',
    });
    const svc = service();

    await svc.processEmails([
      email({
        messageId: '<sentence@example.com>',
        subject: 'Your package has shipped',
        body: 'Track 1ZC6J5620325108524.',
      }),
    ]);
    await svc.postPendingEvents();

    expect(sent[0][0].merchant).toBe('UPS •8524');
  });

  test('spaces posts to stay under the webhook rate limit', async () => {
    const svc = service();

    await svc.processEmails([email()]);
    await svc.postPendingEvents();
    await svc.processEmails([
      email({ messageId: '<message-2@example.com>', subject: 'Chewy: Your order was delivered' }),
    ]);
    await expect(svc.postPendingEvents()).resolves.toBe(0);

    now += 300_000;
    await expect(svc.postPendingEvents()).resolves.toBe(1);
    expect(sent).toHaveLength(2);
  });

  test('keeps a failed post queued for a later retry', async () => {
    result = { ok: false, error: 'http_503', disposition: 'retry', retryAfterMs: 60_000 };
    const svc = service();

    await svc.processEmails([email()]);
    const errors: string[] = [];
    await expect(svc.postPendingEvents(errors)).resolves.toBe(0);
    expect(errors).toEqual(['http_503']);
    expect(getDb().prepare("SELECT delivery_state FROM status_events").get()).toEqual({
      delivery_state: 'pending',
    });

    result = { ok: true };
    now += 61_000;
    await expect(svc.postPendingEvents()).resolves.toBe(1);
  });

  test('rejects bare status words and notification sentences as labels', () => {
    for (const label of [
      'Shipped',
      'Delivered',
      'Arriving',
      'Out for delivery',
      'In transit',
      'Update',
      'Package',
      'MIME-Version: 1.0',
      'Delivers to: Frost Family',
      'A shipment from order 123 is on the way',
    ]) {
      expect(isUsefulLabel(label)).toBe(false);
    }

    for (const label of ['Target', "Lowe's", 'UPS •6784', 'Ravensburger Magical Unicorns XXL Jigsaw Puzzle']) {
      expect(isUsefulLabel(label)).toBe(true);
    }
  });

  test('does not replay an accepted event after a restart', async () => {
    const svc = service();
    await svc.processEmails([email()]);
    await svc.postPendingEvents();

    // A second service instance stands in for a restarted process.
    await expect(service().postPendingEvents()).resolves.toBe(0);
    expect(sent).toHaveLength(1);
  });
});
