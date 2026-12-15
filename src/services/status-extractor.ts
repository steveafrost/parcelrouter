import { detectCarrier, extractTrackingNumberWithConfidence } from '../parser/tracking-patterns';

// Extracts delivery-status signals from a shipping email. Pure and testable:
// status phrasing comes from ordered regex rules, the merchant from the start
// of the subject, and the carrier from the tracking number or the text.
//
// The display uses these fields as a row title, so a merchant that is really
// a sentence fragment is worse than no merchant: the caller can fall back to
// the retailer or to the tracking tail, but it cannot un-see junk.

export interface StatusExtract {
  trackingNumber: string | null;
  carrier: string | null;
  merchant: string | null;
  phrase: NormalizedStatus;
}

export const NORMALIZED_STATUSES = [
  'delivered',
  'out_for_delivery',
  'delayed',
  'shipped',
  'label_created',
  'in_transit',
  'lost',
  'returned',
  'refused',
  'unknown',
] as const;

export type NormalizedStatus = (typeof NORMALIZED_STATUSES)[number];

const CARRIER_PATTERN = /\b(UPS|FedEx|USPS|DHL|OnTrac|LaserShip|Amazon Logistics|Royal Mail|Canada Post)\b/i;

// SeatGeek also uses "delivered" for electronic ticket fulfilment. Scope this
// exclusion to its real sender domain and ticket notices, never the merchant
// name alone. Real tracking or physical-shipment wording takes precedence, so
// mailed tickets still reach the board.
const SEATGEEK_SENDER_RE = /@(?:[a-z0-9-]+\.)*seatgeek\.com$/i;
const PHYSICAL_SHIPMENT_RE = /\b(packages?|parcels?|shipments?|shipping|shipped|tracking number|postage|courier|mailed|out for delivery)\b|\b(physical|paper|printed)\s+tickets?\b|\b(by mail|postal mail)\b/i;

const PHRASE_RULES: Array<{ re: RegExp; status: NormalizedStatus }> = [
  { re: /\bout for delivery\b/i, status: 'out_for_delivery' },
  { re: /\barriving today\b/i, status: 'out_for_delivery' },
  // Terminal exceptions run before the delivered rule so a lost or refused
  // parcel never falls through to delivered or in transit.
  { re: /\b(lost|missing) (in transit|package|parcel|shipment)\b/i, status: 'lost' },
  { re: /\b(package|parcel|shipment|item) (was |is )?(lost|missing)\b/i, status: 'lost' },
  { re: /\breturn(ed)? to sender\b|\breturning to sender\b/i, status: 'returned' },
  { re: /\b(refused|rejected) (at|by) (the )?(door|recipient|address)\b|\bdelivery refused\b|\bshipment refused\b/i, status: 'refused' },
  // Negated or failed delivery is an exception, never a delivery. This must
  // stay above the bare delivered rule.
  { re: /\b(not|never) (been )?(delivered|deliver)\b|\bcould ?n(?:o|')t (be )?deliver\b|\bunable to deliver\b|\bdelivery (failed|was not successful|unsuccessful)\b|\bdelivery attempted\b/i, status: 'delayed' },
  { re: /\bdelivered\b/i, status: 'delivered' },
  { re: /\bdelivery (delayed|exception|attempted)\b/i, status: 'delayed' },
  { re: /\bdelayed\b/i, status: 'delayed' },
  { re: /\blabel created\b/i, status: 'label_created' },
  { re: /\bshipping label\b/i, status: 'label_created' },
  { re: /\bhas shipped\b/i, status: 'shipped' },
  { re: /\bshipped\b/i, status: 'shipped' },
  { re: /\bin transit\b/i, status: 'in_transit' },
  { re: /\bon its way\b/i, status: 'in_transit' },
];

// Senders and subjects that generate high-volume notifications which are never
// package shipments. Their presence polluted the board with rows such as
// "Security alert for …" or "Pingcord mentioned you".
const NON_SHIPPING_SENDER_RE =
  /(notifications?\.google\.com|@pingcord|@discord(app)?\.com|@facebook(?:mail)?\.com|@instagram\.com|@x\.com|@twitter\.com|@zoom\.us|@linkedin\.com|notify@|no-?reply@pingcord)/i;
const NON_SHIPPING_SUBJECT_RE =
  /(security alert|terms of service|privacy policy|sign-?in|login|verify your|was mentioned|mentioned you|sent you a message|password|receipt for your subscription|invoice for|your bill|delivery preferences|notification settings)/i;

export function normalizePhraseToStatus(text: string): NormalizedStatus {
  // Strip negated shipped phrasing first: "has not yet shipped" contains
  // "shipped", which the positive rule would otherwise claim.
  const scrubbed = text.replace(/\b(not (?:yet )?|never )shipped\b/gi, ' pending');
  for (const rule of PHRASE_RULES) {
    if (rule.re.test(scrubbed)) {
      return rule.status;
    }
  }
  return 'unknown';
}

// Words that can start a notification but never a shop name. Matching one of
// these means the capture is sentence filler, not a merchant.
const GENERIC_MERCHANT_RE =
  /^(package|packages|parcel|parcels|shipment|shipments|order|orders|delivery|deliveries|update|notification|tracking|action required|your|you|we|our|this|that|these|those|items?|get ready|part of|just|good|great|important|delivers?|ship to|sold by|return to|view related|download to|a|an|the)\b/i;

// Sentence markers that a brand name does not contain. A merchant may be
// "Lowe's" or "Black & White Roasters", but not "Your order has shipped".
const SENTENCE_MERCHANT_RE = /\b(your|you|we|our|this|that|has|have|is|was|are|were|will|would|can|could|please|thanks|thank)\b/i;

const CARRIER_ONLY_RE = /^(ups|fedex|usps|dhl|ontrac|lasership|amazon logistics|royal mail|canada post)$/i;

export function extractMerchantFromSubject(subject: string): string | null {
  const cleanedSubject = (subject || '')
    .replace(/^\s*(re|fwd?)\s*:\s*/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanedSubject) return null;

  // The merchant is the text before the first colon, or the leading run when
  // the subject has no colon. The leading run is only a candidate: it must
  // survive the junk checks below.
  const colon = cleanedSubject.indexOf(':');
  const raw = colon > 0 ? cleanedSubject.slice(0, colon) : cleanedSubject.match(/^[^:\n,]{2,40}/)?.[0];

  if (!raw) return null;

  const merchant = raw
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?-]+$/g, '')
    .trim();

  if (merchant.length < 2 || merchant.length > 40) return null;
  if (GENERIC_MERCHANT_RE.test(merchant)) return null;
  if (SENTENCE_MERCHANT_RE.test(merchant)) return null;
  if (/[!?]/.test(merchant)) return null;
  if (CARRIER_ONLY_RE.test(merchant)) return null;
  if (merchant.split(' ').length > 5) return null;
  // A bare status word can arrive without a colon ("Shipped", "Delivered").
  if (normalizePhraseToStatus(merchant) !== 'unknown') return null;

  return merchant;
}

export function extractCarrierFromText(text: string): string | null {
  const match = text.match(CARRIER_PATTERN);
  return match ? match[1] : null;
}

export function extractStatus(email: { subject: string; body: string; from: string }): StatusExtract {
  const subject = email.subject || '';
  const body = email.body || '';
  const from = email.from || '';
  const searchText = `${subject} ${body}`;

  if (NON_SHIPPING_SUBJECT_RE.test(subject) || NON_SHIPPING_SENDER_RE.test(from)) {
    return { trackingNumber: null, carrier: null, merchant: null, phrase: 'unknown' };
  }

  const trackingResult = extractTrackingNumberWithConfidence(searchText);
  const trackingNumber = trackingResult ? trackingResult.number : null;

  const detectedCarrier = trackingNumber ? detectCarrier(trackingNumber) : 'Unknown';
  const carrier = detectedCarrier !== 'Unknown' ? detectedCarrier : extractCarrierFromText(searchText);

  const phrase = normalizePhraseToStatus(searchText);

  if (
    SEATGEEK_SENDER_RE.test(from.trim()) &&
    /\btickets?\b/i.test(searchText) &&
    phrase === 'delivered' &&
    !trackingNumber &&
    !carrier &&
    !PHYSICAL_SHIPMENT_RE.test(searchText)
  ) {
    return { trackingNumber: null, carrier: null, merchant: null, phrase: 'unknown' };
  }

  // A tracking number or a stated status makes this a delivery email; a
  // marketing email that merely says "order" does not.
  if (!trackingNumber && phrase === 'unknown') {
    return { trackingNumber: null, carrier: null, merchant: null, phrase };
  }

  return {
    trackingNumber,
    carrier,
    merchant: extractMerchantFromSubject(subject),
    phrase,
  };
}
