#!/usr/bin/env node
// Read-only report of stored package titles that are not names.
// Use it to preview a cleanup before asking for approval. It never writes.
//
//   node scripts/report-generic-titles.mjs ./data/tracker.db
//
// The cleanup itself is a separate, approved change. This script only lists
// what would change and the label each row would get instead.

import Database from 'better-sqlite3';

const dbPath = process.argv[2] || './data/tracker.db';

const GENERIC = [
  /^\s*$/,
  /^(mime-version|content-type|content-transfer-encoding|content-disposition)\b/i,
  /^(delivers? to|ship to|shipping to|sold by|return to|view related|download to|your summary|item #|order #|tracking)\b/i,
  /^[\d\s.,:;#-]+$/,
  /^(shipped|delivered|arriving|out for delivery|in transit|label created|delayed|update|unknown|package|shipment|order|delivery)$/i,
  /^(a|an|the)\s+(shipment|package|parcel|order|delivery)\b/i,
  /\b(is|was|has|have|will)\s+(on the way|shipped|arrived|delivered|arriving)\b/i,
  /\bfrom order\b/i,
];

const isGeneric = value => !value || GENERIC.some(pattern => pattern.test(String(value).trim()));

const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const rows = db
  .prepare('SELECT id, tracking_number, carrier, retailer, product_name FROM tracked_packages ORDER BY created_at DESC')
  .all();

const candidates = rows.filter(row => isGeneric(row.product_name));
const counts = new Map();

console.log(`database: ${dbPath}`);
console.log(`packages: ${rows.length}`);
console.log(`generic titles: ${candidates.length}`);

for (const row of candidates) {
  const tail = row.tracking_number ? String(row.tracking_number).slice(-4) : '';
  const retailer = isGeneric(row.retailer) ? null : String(row.retailer).trim();
  const proposed = retailer
    ? retailer
    : row.carrier && tail
      ? `${row.carrier} •${tail}`
      : tail
        ? `Package •${tail}`
        : row.carrier
          ? `${row.carrier} delivery`
          : 'Delivery update';
  const key = String(row.product_name ?? '(null)').trim() || '(null)';
  counts.set(key, (counts.get(key) || 0) + 1);
  console.log(`  ${row.id}  ${row.carrier || '?'}  ${key}  ->  ${proposed}`);
}

console.log('\nmost common generic titles:');
for (const [title, count] of [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${count}x ${title}`);
}

db.close();
