import type { Database } from 'better-sqlite3';
import { getDb } from '../db/connection';
import type { PackageRepository } from '../db/repositories/package-repository';
import type { ParsedEmail } from '../parser/email-parser';
import { extractStatus, NormalizedStatus, StatusExtract } from './status-extractor';
import { PostResult, postTrmnlEvents, TrmnlEvent } from './trmnl-poster';

// Turns shipping emails into delivery events: regex extraction, SQLite
// dedupe, then a stream post to the TRMNL delivery board. Every external
// dependency degrades gracefully: with no webhook configured the events stay
// in the queue and the dashboard keeps working.

export const STATUS_PHRASES: Record<NormalizedStatus, string> = {
  delivered: 'delivered',
  out_for_delivery: 'out for delivery',
  delayed: 'delayed',
  shipped: 'shipped',
  label_created: 'label created',
  in_transit: 'in transit',
  lost: 'lost in transit',
  returned: 'returned to sender',
  refused: 'delivery refused',
  unknown: 'update',
};

interface StatusEventRow {
  id: number;
  package_id: string | null;
  email_message_id: string;
  tracking_number: string | null;
  status: string;
  phrase: string;
  merchant: string | null;
  product_name: string | null;
  source: string;
  confidence: string | null;
  posted_to_trmnl: number;
  email_date: string | null;
  carrier: string | null;
  expected_delivery: string | null;
  attempts: number;
}

interface DecidedEvent {
  emailMessageId: string;
  trackingNumber: string | null;
  carrier: string | null;
  merchant: string | null;
  productName: string | null;
  status: NormalizedStatus;
  expectedDelivery: string | null;
  source: 'regex';
  confidence: string;
  emailDate: Date;
}

export interface StatusProcessingResult {
  considered: number;
  stored: number;
  skippedUnknown: number;
  duplicates: number;
}

const TRMNL_BATCH_SIZE = 8; // keep webhook payloads well under 2KB
const POST_SPACING_MS = 300_000; // 12 posts/hour, the webhook limit

export class StatusEventService {
  private db: Database;
  private flushing = false;

  constructor(
    private packageRepo: PackageRepository,
    db?: Database,
    private send: (events: TrmnlEvent[]) => Promise<PostResult> = postTrmnlEvents,
    private now: () => number = Date.now,
  ) {
    this.db = db ?? getDb();
    // A crash between remote acceptance and the local commit is ambiguous.
    // Do not automatically replay that batch on restart.
    this.db.prepare(
      `UPDATE status_events SET delivery_state='uncertain', last_error_code='restart_during_send'
       WHERE delivery_state='sending'`
    ).run();
  }

  /**
   * Process a batch of freshly fetched emails for delivery events.
   * Safe to call with every email from a poll window: dedupe is by
   * Message-ID, so re-fetches are harmless.
   */
  async processEmails(emails: ParsedEmail[]): Promise<StatusProcessingResult> {
    const result: StatusProcessingResult = {
      considered: 0,
      stored: 0,
      skippedUnknown: 0,
      duplicates: 0,
    };

    const decisions: DecidedEvent[] = [];

    for (const email of emails) {
      if (!email || typeof email.messageId !== 'string' || !email.messageId) continue;
      if (this.isKnownMessage(email.messageId)) {
        result.duplicates++;
        continue;
      }

      let extract: StatusExtract;
      try {
        if (
          !email.date ||
          !Number.isFinite(email.date.getTime()) ||
          typeof email.body !== 'string' ||
          typeof email.subject !== 'string' ||
          typeof email.from !== 'string'
        ) {
          throw new Error('malformed');
        }
        extract = extractStatus(email);
      } catch {
        this.recordReceipt(email.messageId, 'malformed');
        result.skippedUnknown++;
        continue;
      }

      // Only delivery mail: a tracking number or a plain status phrase.
      // Everything else is noise and is remembered so a refetch stays cheap.
      if (!extract.trackingNumber && extract.phrase === 'unknown') {
        this.recordReceipt(email.messageId, 'ignored');
        continue;
      }

      result.considered++;

      // A tracked email with no recognisable wording still puts the package on
      // the board as an "update": that is honest, and it is better than a
      // package that silently never appears.
      const status: NormalizedStatus = extract.phrase;
      decisions.push({
        emailMessageId: email.messageId,
        trackingNumber: extract.trackingNumber,
        carrier: extract.carrier,
        merchant: extract.merchant,
        productName: null,
        status,
        expectedDelivery: extract.expectedDelivery ?? null,
        source: 'regex',
        confidence: status === 'unknown' ? 'low' : 'medium',
        emailDate: email.date,
      });
    }

    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO status_events
        (email_message_id, tracking_number, status, phrase, merchant, product_name, source, confidence, email_date, carrier, expected_delivery)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const decision of decisions) {
      const info = insert.run(
        decision.emailMessageId,
        decision.trackingNumber,
        decision.status,
        STATUS_PHRASES[decision.status],
        decision.merchant,
        decision.productName,
        decision.source,
        decision.confidence,
        decision.emailDate.toISOString(),
        decision.carrier,
        decision.expectedDelivery,
      );
      if (info.changes > 0) result.stored++;
    }

    return result;
  }

  /** Posts queued events oldest-first in small batches, one request per window. */
  async postPendingEvents(postErrors: string[] = []): Promise<number> {
    if (this.flushing) return 0;
    this.flushing = true;
    let posted = 0;

    try {
      const control = this.db
        .prepare('SELECT not_before FROM delivery_control WHERE id=1')
        .get() as { not_before: number } | undefined;
      if (control && control.not_before > this.now()) return 0;

      const pending = this.db
        .prepare(
          `SELECT * FROM status_events WHERE delivery_state='pending' ORDER BY id ASC LIMIT 200`
        )
        .all() as StatusEventRow[];

      for (let i = 0; i < pending.length; ) {
        // Keep stream ordering: a deferred oldest row holds newer rows.
        const first = this.db
          .prepare('SELECT next_attempt_at FROM status_events WHERE id=?')
          .get(pending[i].id) as { next_attempt_at: number } | undefined;
        if (first && first.next_attempt_at > this.now()) break;

        const batch: StatusEventRow[] = [];
        const events: TrmnlEvent[] = [];

        while (i < pending.length && batch.length < TRMNL_BATCH_SIZE) {
          const row = pending[i];
          const event: TrmnlEvent = {
            merchant: this.resolveMerchant(row).slice(0, 160),
            phrase: row.phrase || STATUS_PHRASES[(row.status as NormalizedStatus) ?? 'unknown'] || 'update',
            carrier: this.resolveCarrier(row).slice(0, 80),
            tracking: (row.tracking_number ?? '').slice(0, 120),
            ...(row.expected_delivery ? { expected: row.expected_delivery } : {}),
            at: Math.floor(
              (row.email_date ? Date.parse(row.email_date) || this.now() : this.now()) / 1000
            ),
          };

          const size = Buffer.byteLength(
            JSON.stringify({
              merge_variables: { events: [...events, event] },
              merge_strategy: 'stream',
              stream_limit: 20,
            })
          );
          if (size > 2000) {
            if (batch.length) break;
            this.db
              .prepare(
                "UPDATE status_events SET delivery_state='blocked',last_error_code='payload_too_large' WHERE id=?"
              )
              .run(row.id);
            i++;
            break;
          }

          batch.push(row);
          events.push(event);
          i++;
        }

        if (!batch.length) continue;

        const ids = batch.map(row => row.id);
        const placeholders = ids.map(() => '?').join(',');
        this.db
          .prepare(
            `UPDATE status_events SET delivery_state='sending',attempts=attempts+1 WHERE id IN (${placeholders})`
          )
          .run(...ids);

        let res: PostResult;
        try {
          res = await this.send(events);
        } catch {
          res = { ok: false, error: 'response_unknown', disposition: 'uncertain' };
        }

        if (res.ok) {
          this.db.transaction(() => {
            this.db
              .prepare(
                `UPDATE status_events SET posted_to_trmnl=1,delivery_state='accepted',accepted_at=?,
                 last_error_code=NULL,next_attempt_at=0 WHERE id IN (${placeholders})`
              )
              .run(new Date(this.now()).toISOString(), ...ids);
            this.db
              .prepare('UPDATE delivery_control SET not_before=? WHERE id=1')
              .run(this.now() + POST_SPACING_MS);
          })();
          posted += batch.length;
          break;
        }

        const disposition = res.disposition ?? 'uncertain';
        const code = res.error ?? 'response_unknown';
        postErrors.push(code);
        const attempt = Math.max(...batch.map(row => row.attempts)) + 1;
        const delay = Math.max(
          res.retryAfterMs ?? 0,
          Math.min(3_600_000, 60_000 * 2 ** Math.min(attempt - 1, 6))
        );
        const next = disposition === 'retry' ? this.now() + delay : 0;
        this.db.transaction(() => {
          this.db
            .prepare(
              `UPDATE status_events SET delivery_state=?,last_error_code=?,next_attempt_at=?
               WHERE id IN (${placeholders})`
            )
            .run(disposition === 'retry' ? 'pending' : disposition, code, next, ...ids);
          if (disposition === 'retry') {
            this.db.prepare('UPDATE delivery_control SET not_before=? WHERE id=1').run(next);
          }
        })();
        // Stop after any failure; no burst of failures or later rows overtaking.
        break;
      }

      return posted;
    } finally {
      this.flushing = false;
    }
  }

  /**
   * The row title on the delivery board. Never the bare word "Package": that
   * is what made every parcel look identical. Prefer the stated merchant, then
   * the package's retailer, then a usable product name, then a carrier and
   * tracking tail that is unique per parcel.
   */
  private resolveMerchant(row: StatusEventRow): string {
    if (row.merchant && isUsefulLabel(row.merchant)) return row.merchant.trim();

    const pkg = row.tracking_number
      ? this.packageRepo.findByTrackingNumber(row.tracking_number)
      : undefined;

    if (pkg?.retailer && isUsefulLabel(pkg.retailer)) return pkg.retailer.trim();
    if (pkg?.productName && isUsefulLabel(pkg.productName)) return pkg.productName.trim();

    const carrier = this.resolveCarrier(row);
    const tail = row.tracking_number ? row.tracking_number.slice(-4) : '';

    if (carrier && tail) return `${carrier} •${tail}`;
    if (carrier) return `${carrier} delivery`;
    if (tail) return `Package •${tail}`;

    return 'Delivery update';
  }

  private resolveCarrier(row: StatusEventRow): string {
    if (row.carrier) return row.carrier;
    if (!row.tracking_number) return '';
    return this.packageRepo.findByTrackingNumber(row.tracking_number)?.carrier ?? '';
  }

  private isKnownMessage(messageId: string): boolean {
    return (
      !!this.db.prepare('SELECT 1 FROM status_events WHERE email_message_id = ?').get(messageId) ||
      !!this.db.prepare('SELECT 1 FROM email_receipts WHERE message_id=?').get(messageId)
    );
  }

  private recordReceipt(messageId: string, outcome: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO email_receipts (message_id,outcome) VALUES (?,?)')
      .run(messageId, outcome);
  }
}

// Labels that are sentence fragments, file headers or addresses rather than a
// shop or product name. The live database held titles such as
// "MIME-Version: 1.0" and "Delivers to: …"; none of them belongs on a screen.
export function isUsefulLabel(value: string | null | undefined): boolean {
  if (!value) return false;
  const label = value.trim();
  if (label.length < 2 || label.length > 120) return false;
  if (/^(mime-version|content-type|content-transfer-encoding)\b/i.test(label)) return false;
  if (/^(delivers? to|ship to|shipping to|sold by|return to|view related|download to|your summary|item #|order #|tracking)\b/i.test(label)) return false;
  if (/^package delivery$/i.test(label)) return false;
  if (/^[\d\s.,:;#-]+$/.test(label)) return false;
  // A bare status word is not a name. The live database held titles such as
  // "Shipped" and "Delivered"; those rows are indistinguishable from each
  // other, which is the same defect as "Package".
  if (/^(shipped|delivered|arriving|out for delivery|in transit|label created|delayed|update|unknown|package|shipment|order|delivery)$/i.test(label)) return false;
  // A whole notification sentence is not a row title. "A shipment from order
  // … is on the way" reads as noise on a small screen; the carrier and the
  // tracking tail identify the parcel better.
  if (/^(a|an|the)\s+(shipment|package|parcel|order|delivery)\b/i.test(label)) return false;
  if (/\b(is|was|has|have|will)\s+(on the way|shipped|arrived|delivered|arriving)\b/i.test(label)) return false;
  if (/\bfrom order\b/i.test(label)) return false;
  return true;
}
