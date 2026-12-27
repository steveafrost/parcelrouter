import { parseEmail } from '../../parser/email-parser';
import { extractStatus } from '../status-extractor';
import { closeDb, getDb, initDb } from '../../db/connection';
import { PackageRepository } from '../../db/repositories/package-repository';
import { StatusEventService } from '../status-event-service';

// Isolated raw-MIME fixtures shaped like the live notices that produced
// wrong board rows on 2026-12-22..26. No real account names or live IDs.

const AMAZON_SHIPPED_RAW = `Return-path: <202612261715309d46eff5d1c542cd973445875a90p0na-C3JARHNJLLDU0D@bounces.amazon.com>
From: "Amazon.com" <shipment-tracking@amazon.com>
To: customer@example.com
Subject: Shipped 1 item: Household Supplies
Date: Sat, 26 Dec 2026 17:15:31 +0000
Message-ID: <0001.abc@email.amazonses.com>
MIME-Version: 1.0
Content-Type: multipart/alternative; boundary="b1"

--b1
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: quoted-printable

Steve, your package was shipped!
Ordered Shipped Out for delivery Delivered Arriving tomorrow
Track your shipment: https://example.com/r?M=3Durn:rtn:msg:202612261715309=
d46eff5d1c542cd973445875a90p0na
Order # 113-0129932-9738622
--b1
Content-Type: text/html; charset=UTF-8

<html><body><p>Steve, your package was shipped!</p><p>Ordered Shipped Out for delivery Delivered Arriving tomorrow</p></body></html>
--b1--
`;

const AMAZON_ORDERED_RAW = `Return-path: <20261223213912abc@bounces.amazon.com>
From: "Amazon.com" <auto-confirm@amazon.com>
To: customer@example.com
Subject: Ordered 1 item: Household Supplies
Date: Wed, 23 Dec 2026 21:39:12 +0000
Message-ID: <0002.abc@email.amazonses.com>
MIME-Version: 1.0
Content-Type: text/plain; charset=UTF-8

Steve, thanks for your order!
Ordered Shipped Out for delivery Delivered Arriving Sunday
Order # 113-0129932-9738622
`;

const HEALTHCHECKS_RAW = `Return-path: <notice@mail.healthchecks.io>
DKIM-Signature: a=rsa-sha256; bh=abc; d=healthchecks.io; s=mail;
 h=from:to:subject:references:list-unsubscribe; i=@healthchecks.io; s=mail;
 t=1798327473; v=1; x=1798759473;
 b=abc123
From: "Healthchecks.io" <healthchecks.io@healthchecks.io>
To: customer@example.com
Subject: UP | External Monitor
Date: Sat, 26 Dec 2026 23:24:33 +0000
Message-ID: <179832747365.1@healthchecks.io>
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

The check "External Monitor" has gone up. The downtime lasted 6 minutes.
Status changed to up at: Sat, 26 Dec 2026 19:42:33 -0500
Regards,
Healthchecks.io
`;

const FOURSQUARE_RAW = `Return-path: <support@foursquare.com>
From: Foursquare Support <customersupport@foursquare.com>
To: customer@example.com
Subject: [Foursquare Support] Pending request: Foursquare - Regarding Your Privacy Request
Date: Sat, 26 Dec 2026 04:39:27 +0000
Message-ID: <0004@foursquare.com>
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

Hi,
We need the URL of your profile to locate your account.
Regards, Customer Support | Foursquare
This email is a service from Customer Support. Delivered by Zendesk [1DGEND]
`;

const CASAMERA_DELIVERED_RAW = `Return-path: <support@casamera.com>
From: Casamera <support@casamera.com>
To: customer@example.com
Subject: A shipment from order #47449 has been delivered
Date: Thu, 24 Dec 2026 20:15:21 +0000
Message-ID: <0005@casamera.com>
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

Your order has been delivered.
USPS tracking number: 94001118995600012345
`;

describe('status ingestion from real-world mail shapes', () => {
  test('Amazon shipped notice: no Return-path pseudo-tracking, no template out-for-delivery', () => {
    const result = extractStatus({
      from: 'shipment-tracking@amazon.com',
      subject: 'Shipped 1 item: Household Supplies',
      body: AMAZON_SHIPPED_RAW,
    });

    expect(result.trackingNumber).toBeNull();
    expect(result.carrier).toBeNull();
    expect(result.phrase).toBe('shipped');
    expect(result.merchant).toBe('Amazon');
  });

  test('Amazon shipped raw MIME does not create a false review tracking number', () => {
    expect(parseEmail({
      messageId: '<0001@example.com>',
      from: 'shipment-tracking@amazon.com',
      subject: 'Shipped 1 item: Household Supplies',
      body: AMAZON_SHIPPED_RAW,
      date: new Date('2026-12-26T17:15:31Z'),
    })).toBeNull();
  });

  test('Amazon order confirmation progress labels are not an out-for-delivery event', () => {
    const result = extractStatus({
      from: 'auto-confirm@amazon.com',
      subject: 'Ordered 1 item: Household Supplies',
      body: AMAZON_ORDERED_RAW,
    });

    expect(result.trackingNumber).toBeNull();
    expect(result.phrase).toBe('unknown');
  });

  test('Healthchecks alert: DKIM timestamp is not a DHL tracking update', () => {
    const result = extractStatus({
      from: 'healthchecks.io@healthchecks.io',
      subject: 'UP | External Monitor',
      body: HEALTHCHECKS_RAW,
    });

    expect(result).toEqual({
      trackingNumber: null,
      carrier: null,
      merchant: null,
      phrase: 'unknown',
    });
  });

  test('Foursquare service footer "Delivered by Zendesk" is not a delivery', () => {
    const result = extractStatus({
      from: 'customersupport@foursquare.com',
      subject: '[Foursquare Support] Pending request: Foursquare - Regarding Your Privacy Request',
      body: FOURSQUARE_RAW,
    });

    expect(result.trackingNumber).toBeNull();
    expect(result.phrase).toBe('unknown');
  });

  test('truncated header-only mail does not turn bounce ids or DKIM timestamps into tracking', () => {
    const raw = `Return-path: <202612261715309d46eff5d1c542cd973445875a90p0na@bounces.amazon.com>
DKIM-Signature: a=rsa-sha256; t=1798327473; b=abc
From: "Amazon.com" <shipment-tracking@amazon.com>
Subject: Shipped 1 item: Household Supplies
Date: Sat, 26 Dec 2026 17:15:31 +0000
Message-ID: <0001-truncated@example.com>
MIME-Version: 1.0
Content-Type: text/plain; charset=UTF-8`;

    expect(extractStatus({
      from: 'shipment-tracking@amazon.com',
      subject: 'Shipped 1 item: Household Supplies',
      body: raw,
    })).toEqual({ trackingNumber: null, carrier: null, merchant: null, phrase: 'unknown' });
    expect(parseEmail({
      messageId: '<0001-truncated@example.com>',
      from: 'shipment-tracking@amazon.com',
      subject: 'Shipped 1 item: Household Supplies',
      body: raw,
      date: new Date('2026-12-26T17:15:31Z'),
    })).toBeNull();
  });

  test('real physical delivery and USPS tracking are preserved', () => {
    const result = extractStatus({
      from: 'support@casamera.com',
      subject: 'A shipment from order #47449 has been delivered',
      body: CASAMERA_DELIVERED_RAW,
    });

    expect(result).toMatchObject({
      trackingNumber: '94001118995600012345',
      carrier: 'USPS',
      phrase: 'delivered',
    });
  });
});


describe('status event ingestion with isolated fixtures', () => {
  afterEach(() => closeDb());

  test('stores the Amazon shipment once with no pseudo-tracking and ignores noise mail', async () => {
    initDb(':memory:');
    const sent: any[] = [];
    const svc = new StatusEventService(
      new PackageRepository(getDb()),
      getDb(),
      async events => { sent.push(...events); return { ok: true }; },
      () => Date.parse('2026-12-26T17:35:00Z'),
    );

    const result = await svc.processEmails([
      { messageId: '<amazon-shipped@example.com>', from: 'shipment-tracking@amazon.com', subject: 'Shipped 1 item: Household Supplies', body: AMAZON_SHIPPED_RAW, date: new Date('2026-12-26T17:15:31Z') },
      { messageId: '<amazon-ordered@example.com>', from: 'auto-confirm@amazon.com', subject: 'Ordered 1 item: Household Supplies', body: AMAZON_ORDERED_RAW, date: new Date('2026-12-23T21:39:12Z') },
      { messageId: '<healthcheck@example.com>', from: 'healthchecks.io@healthchecks.io', subject: 'UP | External Monitor', body: HEALTHCHECKS_RAW, date: new Date('2026-12-26T23:24:33Z') },
      { messageId: '<foursquare@example.com>', from: 'customersupport@foursquare.com', subject: '[Foursquare Support] Pending request', body: FOURSQUARE_RAW, date: new Date('2026-12-26T04:39:27Z') },
    ]);

    expect(result.stored).toBe(1);
    await svc.postPendingEvents();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ merchant: 'Amazon', phrase: 'shipped', carrier: '', tracking: '' });
    expect(getDb().prepare('SELECT tracking_number, status FROM status_events').all()).toEqual([
      { tracking_number: null, status: 'shipped' },
    ]);
  });
});
