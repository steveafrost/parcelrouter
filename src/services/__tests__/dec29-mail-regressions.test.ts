import { closeDb, getDb, initDb } from '../../db/connection';
import { PackageRepository } from '../../db/repositories/package-repository';
import { extractExpectedDelivery, extractStatus, normalizePhraseToStatus } from '../status-extractor';
import { StatusEventService } from '../status-event-service';

// Synthetic shapes copied from the Dec 28-29 notices, with test IDs and no
// live addresses or URLs. Grove sends through a private relay, so the brand is
// in the subject/body rather than the From domain.
const BOUNCE = {
  from: 'mailer-daemon@relay.example',
  fromName: 'Mail Delivery System',
  subject: 'Undelivered Mail Returned to Sender',
  body: 'This is a system-generated message to inform you that your email could not\nbe delivered to one or more recipients.\nDetails of the email and the error are as follows:',
  date: new Date('2026-12-28T14:20:16Z'),
};

const GROVE_SHIPPED = {
  from: 'grove-relay@example.com',
  fromName: 'Grove Collaborative',
  subject: 'Good news: Your Grove order shipped!',
  body: 'Grove Collaborative\nYour order just shipped.\nFor this order that is Amazon Shipping. Amazon only handles\nthe delivery; everything else is Grove.\nTrack your shipment anytime:\nTBA555666777888 via Amazon',
  date: new Date('2026-12-28T15:12:23Z'),
};

const GROVE_ARRIVING = {
  from: 'grove-relay@example.com',
  fromName: 'Grove Collaborative',
  subject: '🚚 Your order is arriving soon',
  body: 'Grove Collaborative\nYour order is arriving soon.\nESTIMATED DELIVERY\nFri, Jan 1\nAmazon Shipping has your order and shared an estimated arrival. We’ll let you know when it’s out for delivery.\nTRACK YOUR ORDER\nTBA555666777888',
  date: new Date('2026-12-29T14:46:43Z'),
};

function parsed(email: typeof BOUNCE, messageId: string) {
  return { ...email, messageId };
}

describe('Dec 29 mail regressions', () => {
  afterEach(() => closeDb());

  test('a mailer-daemon bounce is ignored, not returned to sender', () => {
    expect(extractStatus(BOUNCE)).toEqual({
      trackingNumber: null,
      carrier: null,
      merchant: null,
      phrase: 'unknown',
    });
    expect(normalizePhraseToStatus(BOUNCE.subject)).toBe('returned');
    expect(normalizePhraseToStatus(`This is a system-generated message. ${BOUNCE.subject}`)).toBe('returned');
  });

  test('real returned-to-sender shipment wording is still a returned event', () => {
    const result = extractStatus({
      from: 'support@carrier.example',
      fromName: 'Example Carrier',
      subject: 'Your package was returned to sender',
      body: 'Your parcel was returned to sender. UPS tracking 1Z999AA10123456784.',
      date: new Date('2026-12-29T10:00:00Z'),
    });
    expect(result.phrase).toBe('returned');
    expect(result.trackingNumber).toBe('1Z999AA10123456784');
    expect(result.carrier).toBe('UPS');
  });

  test('Grove shipped mail gets Grove from the brand phrase; ETA is absent', () => {
    expect(extractStatus(GROVE_SHIPPED)).toEqual({
      trackingNumber: 'TBA555666777888',
      carrier: 'Amazon',
      merchant: 'Grove',
      phrase: 'shipped',
    });
  });

  test('Grove arriving mail keeps the future ETA separate and does not claim out for delivery', () => {
    const result = extractStatus(GROVE_ARRIVING);
    expect(result.trackingNumber).toBe('TBA555666777888');
    expect(result.carrier).toBe('Amazon');
    expect(result.merchant).toBe('Grove');
    expect(result.phrase).toBe('in_transit');
    expect(result.expectedDelivery).toBe('2027-01-01');
    expect(normalizePhraseToStatus('Your order is arriving soon')).toBe('in_transit');
    expect(normalizePhraseToStatus('We’ll let you know when it’s out for delivery.')).toBe('unknown');
    expect(normalizePhraseToStatus('We will let you know when it is out for delivery.')).toBe('unknown');
    expect(normalizePhraseToStatus('arriving today')).toBe('out_for_delivery');
  });

  test('expected date resolves a missing year with the weekday; explicit years stay fixed', () => {
    const ref = new Date('2026-12-29T14:46:43Z');
    expect(extractExpectedDelivery('', 'ESTIMATED DELIVERY\nFri, Jan 1', ref)).toBe('2027-01-01');
    expect(extractExpectedDelivery('', 'Expected delivery: Friday, January 1, 2027', ref)).toBe('2027-01-01');
    expect(extractExpectedDelivery('', 'Estimated arrival: Thu, Dec 24', new Date('2026-12-20T12:00:00Z'))).toBe('2026-12-24');
    expect(extractExpectedDelivery('', 'ESTIMATED DELIVERY\nFri, Jan 1')).toBeNull();
    expect(extractExpectedDelivery('', '3-5 day carbon-neutral shipping.', ref)).toBeNull();
  });

  test('ingestion ignores the bounce and stores Grove events with separate ETA', async () => {
    initDb(':memory:');
    const sent: any[] = [];
    const svc = new StatusEventService(
      new PackageRepository(getDb()),
      getDb(),
      async events => { sent.push(...events); return { ok: true }; },
      () => Date.parse('2026-12-29T15:00:06Z'),
    );

    const result = await svc.processEmails([
      parsed(BOUNCE, '<bounce@example.com>'),
      parsed(GROVE_SHIPPED, '<grove-shipped@example.com>'),
      parsed(GROVE_ARRIVING, '<grove-arriving@example.com>'),
    ]);
    expect(result).toMatchObject({ considered: 2, stored: 2 });
    expect(getDb().prepare("SELECT message_id,outcome FROM email_receipts WHERE message_id='<bounce@example.com>'").get())
      .toEqual({ message_id: '<bounce@example.com>', outcome: 'ignored' });

    await svc.postPendingEvents();
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      merchant: 'Grove', phrase: 'shipped', carrier: 'Amazon', tracking: 'TBA555666777888',
    });
    expect(sent[0]).not.toHaveProperty('expected');
    expect(sent[1]).toMatchObject({
      merchant: 'Grove', phrase: 'in transit', carrier: 'Amazon', tracking: 'TBA555666777888', expected: '2027-01-01',
    });

    expect(getDb().prepare('SELECT status, phrase, merchant, expected_delivery FROM status_events ORDER BY id').all()).toEqual([
      { status: 'shipped', phrase: 'shipped', merchant: 'Grove', expected_delivery: null },
      { status: 'in_transit', phrase: 'in transit', merchant: 'Grove', expected_delivery: '2027-01-01' },
    ]);
  });

  test('a second package with its own tracking stays separate and no bounce row is stored', async () => {
    initDb(':memory:');
    const sent: any[] = [];
    const svc = new StatusEventService(
      new PackageRepository(getDb()),
      getDb(),
      async events => { sent.push(...events); return { ok: true }; },
      () => Date.parse('2026-12-29T15:00:06Z'),
    );
    await svc.processEmails([
      parsed(GROVE_ARRIVING, '<grove-arriving@example.com>'),
      parsed({
        from: 'support@casamera.example',
        fromName: 'Casamera',
        subject: 'Casamera: Your package was delivered',
        body: 'Your order was delivered. USPS tracking 9400111899560001234567.',
        date: new Date('2026-12-29T15:01:00Z'),
      }, '<delivered@example.com>'),
    ]);
    await svc.postPendingEvents();
    expect(sent.map(e => e.tracking)).toEqual(['TBA555666777888', '9400111899560001234567']);
    expect(sent.map(e => e.merchant)).toEqual(['Grove', 'Casamera']);
    expect(sent[0]).toMatchObject({ expected: '2027-01-01', phrase: 'in transit' });
    expect(sent[1]).toMatchObject({ phrase: 'delivered' });
  });
});
