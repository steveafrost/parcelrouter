import { closeDb, getDb, initDb } from '../../db/connection';
import { PackageRepository } from '../../db/repositories/package-repository';
import { extractStatus } from '../status-extractor';
import { StatusEventService } from '../status-event-service';

// Synthetic shapes copied from the Dec 26 and Dec 31 live notices. No real
// addresses, message IDs or full live tracking numbers.

const monitorAlert = (direction: 'up' | 'down', reference: string) => ({
  from: 'alerts@monitor.example',
  fromName: 'Monitor',
  subject: `${direction.toUpperCase()} | External Monitor`,
  body: `The check "External Monitor" has gone ${direction}. Reference ${reference}.`,
  date: new Date('2026-12-30T17:00:00Z'),
});

const GROVE_UNBOXING = {
  from: 'grove-relay@example.com',
  fromName: 'Grove Collaborative',
  subject: "🎉 It's unboxing time! ",
  body: 'Your order has arrived. Delivered today.\nGrove Collaborative\nAmazon Shipping tracking TBA555666777888.',
  date: new Date('2026-12-31T03:38:41Z'),
};

const AMAZON_TRACKINGLESS = {
  from: 'order-update@amazon.com',
  fromName: 'Amazon.com',
  subject: 'Delivered 1 item: Household Supplies',
  body: 'Your package was delivered! Delivered today. Your package was left near the front door.',
  date: new Date('2026-12-27T23:49:14Z'),
};

describe('non-delivery monitor alerts and genuine deliveries', () => {
  test.each([
    ['UP', monitorAlert('up', '1798327473')],
    ['DOWN', monitorAlert('down', '1798327303')],
  ])('%s | External Monitor alert is rejected, even with a reference number', (_direction, alert) => {
    expect(extractStatus(alert)).toEqual({
      trackingNumber: null,
      carrier: null,
      merchant: null,
      phrase: 'unknown',
    });
  });

  test('genuine tracked delivery keeps its tracking number and gets the brand from the body', () => {
    expect(extractStatus(GROVE_UNBOXING)).toMatchObject({
      trackingNumber: 'TBA555666777888',
      carrier: 'Amazon',
      merchant: 'Grove',
      phrase: 'delivered',
    });
  });

  test('genuine trackingless delivery stays accepted with its sender brand', () => {
    expect(extractStatus(AMAZON_TRACKINGLESS)).toEqual({
      trackingNumber: null,
      carrier: null,
      merchant: 'Amazon',
      phrase: 'delivered',
    });
  });

  test('ingestion stores only the two genuine deliveries and posts no monitor alerts', async () => {
    initDb(':memory:');
    const sent: any[] = [];
    const svc = new StatusEventService(
      new PackageRepository(getDb()),
      getDb(),
      async events => { sent.push(...events); return { ok: true }; },
      () => Date.parse('2026-12-31T04:00:02Z'),
    );

    const result = await svc.processEmails([
      { ...monitorAlert('up', '1798327473'), messageId: '<alert-up@example.com>' },
      { ...monitorAlert('down', '1798327303'), messageId: '<alert-down@example.com>' },
      { ...GROVE_UNBOXING, messageId: '<grove-unboxing@example.com>' },
      { ...AMAZON_TRACKINGLESS, messageId: '<amazon-trackingless@example.com>' },
    ]);

    expect(result).toMatchObject({ considered: 2, stored: 2, skippedUnknown: 0 });
    expect(getDb().prepare('SELECT message_id, outcome FROM email_receipts ORDER BY message_id').all()).toEqual([
      { message_id: '<alert-down@example.com>', outcome: 'ignored' },
      { message_id: '<alert-up@example.com>', outcome: 'ignored' },
    ]);

    await svc.postPendingEvents();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      merchant: 'Grove', phrase: 'delivered', carrier: 'Amazon', tracking: 'TBA555666777888',
    });
    expect(sent[1]).toMatchObject({
      merchant: 'Amazon', phrase: 'delivered', carrier: '', tracking: '',
    });
    expect(sent.some(e => /External Monitor/i.test(e.merchant))).toBe(false);
    closeDb();
  });
});
