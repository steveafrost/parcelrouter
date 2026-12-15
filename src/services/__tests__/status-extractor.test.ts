import { extractMerchantFromSubject, extractStatus, normalizePhraseToStatus } from '../status-extractor';

describe('status-extractor', () => {
  describe('normalizePhraseToStatus', () => {
    test('maps plain phrases to normalized statuses', () => {
      expect(normalizePhraseToStatus('Your package was delivered today')).toBe('delivered');
      expect(normalizePhraseToStatus('out for delivery')).toBe('out_for_delivery');
      expect(normalizePhraseToStatus('arriving today by 9pm')).toBe('out_for_delivery');
      expect(normalizePhraseToStatus('delivery delayed due to weather')).toBe('delayed');
      expect(normalizePhraseToStatus('your label created notification')).toBe('label_created');
      expect(normalizePhraseToStatus('your order has shipped')).toBe('shipped');
      expect(normalizePhraseToStatus('was delivered on Tuesday')).toBe('delivered');
    });

    test('returns unknown for non-status text', () => {
      expect(normalizePhraseToStatus('Thanks for your order!')).toBe('unknown');
      expect(normalizePhraseToStatus('')).toBe('unknown');
    });

    test('does not read a negated delivery as delivered', () => {
      expect(normalizePhraseToStatus('Your package was not delivered')).toBe('delayed');
      expect(normalizePhraseToStatus('We could not deliver your package')).toBe('delayed');
      expect(normalizePhraseToStatus('Your item has not been delivered yet')).toBe('delayed');
      expect(normalizePhraseToStatus('Delivery attempted - package could not be delivered')).toBe('delayed');
    });

    test('still reads genuine delivery phrasing as delivered', () => {
      for (const phrase of [
        'Your package was delivered',
        'Your package was delivered today at 3:12 PM',
        'Delivered, front door',
        'Delivered to your mailbox',
        'Your order has been delivered',
        'It was delivered on Tuesday',
      ]) {
        expect(normalizePhraseToStatus(phrase)).toBe('delivered');
      }
    });

    test('keeps shipment negation out of shipped', () => {
      expect(normalizePhraseToStatus('Your order has not yet shipped')).toBe('unknown');
    });

    test('recognises terminal exceptions instead of falling back to moving', () => {
      expect(normalizePhraseToStatus('Package lost in transit')).toBe('lost');
      expect(normalizePhraseToStatus('Your shipment is lost')).toBe('lost');
      expect(normalizePhraseToStatus('Returned to sender')).toBe('returned');
      expect(normalizePhraseToStatus('Your package was refused at the door')).toBe('refused');
    });
  });

  describe('extractMerchantFromSubject', () => {
    test('pulls the leading brand from a notification subject', () => {
      expect(extractMerchantFromSubject('Chewy: Your order has shipped')).toBe('Chewy');
      expect(extractMerchantFromSubject('Apple Store: delivery update')).toBe('Apple Store');
      expect(extractMerchantFromSubject("Lowe's: Your order was delivered")).toBe("Lowe's");
    });

    test('never returns generic notification filler as a merchant', () => {
      for (const subject of [
        'Your package has shipped',
        'Package delivered',
        'Shipped',
        'A shipment from order #1373325 is on the way!',
        'Delivers to: Frost Family, 2789 Colony Rd',
        'Notification: something happened',
        'Get ready for something special!',
      ]) {
        expect(extractMerchantFromSubject(subject)).toBeNull();
      }
    });

    test('rejects a carrier name: the carrier field carries it', () => {
      expect(extractMerchantFromSubject('UPS: Your package has shipped')).toBeNull();
    });
  });

  describe('extractStatus', () => {
    const ticketNotice = {
      from: 'orders@seatgeek.com',
      subject: 'SeatGeek: order delivered',
      body: 'Your digital tickets have been delivered. View tickets in the app.',
    };

    test('ignores SeatGeek digital ticket delivery with no shipment evidence', () => {
      expect(extractStatus(ticketNotice)).toEqual({
        trackingNumber: null,
        carrier: null,
        merchant: null,
        phrase: 'unknown',
      });
    });

    test('also matches a SeatGeek sender subdomain with generic ticket wording', () => {
      const result = extractStatus({
        ...ticketNotice,
        from: 'orders@mail.seatgeek.com',
        body: 'Your tickets were delivered. Enjoy the event.',
      });
      expect(result.phrase).toBe('unknown');
    });

    test('preserves a physical ticket shipment with a tracking number', () => {
      const event = extractStatus({
        ...ticketNotice,
        body: 'Tickets delivered. Track 1Z999AA10123456784.',
      });
      expect(event.phrase).toBe('delivered');
      expect(event.trackingNumber).toBe('1Z999AA10123456784');
      expect(event.carrier).toBe('UPS');
    });

    test('preserves delivery with an actual carrier even without tracking', () => {
      expect(extractStatus({ ...ticketNotice, body: 'Tickets delivered by FedEx.' })).toMatchObject({
        phrase: 'delivered',
        carrier: 'FedEx',
      });
    });

    test('does not treat pickups as the UPS carrier', () => {
      const result = extractStatus({
        ...ticketNotice,
        body: 'Digital tickets delivered. No pickups needed.',
      });
      expect(result.phrase).toBe('unknown');
    });

    test('finds tracking number, carrier, merchant, and phrase together', () => {
      const result = extractStatus({
        subject: 'Chewy: Your order has shipped',
        body: 'Your Chewy order is on its way. FedEx tracking 771012345678.',
        from: 'shipment@chewy.com',
      });
      expect(result.trackingNumber).toBe('771012345678');
      expect(result.carrier).toBe('FedEx');
      expect(result.merchant).toBe('Chewy');
      expect(result.phrase).toBe('shipped');
    });

    test('detects carrier from the tracking number format when the text omits it', () => {
      const result = extractStatus({
        subject: 'Your package is on the way',
        body: 'Track with 1Z999AA10123456784 for details.',
        from: 'noreply@example.com',
      });
      expect(result.trackingNumber).toBe('1Z999AA10123456784');
      expect(result.carrier).toBe('UPS');
    });

    test('keeps a tracked email with no plain status wording as an update', () => {
      const result = extractStatus({
        subject: 'Order received',
        body: 'We received your order 94001118995600012345.',
        from: 'store@example.com',
      });
      expect(result.trackingNumber).toBe('94001118995600012345');
      expect(result.phrase).toBe('unknown');
    });
  });
});
