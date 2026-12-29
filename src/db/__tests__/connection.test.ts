import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import DatabaseConstructor from 'better-sqlite3';
import { getDb, initDb, closeDb } from '../connection';

describe('Database Connection', () => {
  afterEach(() => {
    closeDb();
  });

  test('initDb creates tables', () => {
    const db = initDb(':memory:');
    expect(db).toBeDefined();
    expect(typeof db.prepare).toBe('function');
    
    // Check tables exist
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'"
    ).all() as { name: string }[];
    
    const tableNames = tables.map(t => t.name);
    expect(tableNames).toContain('tracked_packages');
    expect(tableNames).toContain('review_items');
    expect(tableNames).toContain('tracking_events');
    expect(tableNames).toContain('last_poll');
    expect(tableNames).toContain('imap_cursors');
    expect(tableNames).toContain('parcel_sync_jobs');
  });

  test('getDb returns same instance', () => {
    initDb(':memory:');
    const db1 = getDb();
    const db2 = getDb();
    expect(db1).toBe(db2);
  });

  test('adds expected_delivery to an existing status_events table', () => {
    const dir = mkdtempSync(join(process.cwd(), '.tmp-db-'));
    const path = join(dir, 'tracker.db');
    try {
      const old = new DatabaseConstructor(path);
      old.exec(`CREATE TABLE status_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        package_id TEXT,
        email_message_id TEXT UNIQUE NOT NULL,
        tracking_number TEXT,
        status TEXT NOT NULL,
        phrase TEXT,
        merchant TEXT,
        product_name TEXT,
        source TEXT NOT NULL,
        confidence TEXT,
        posted_to_trmnl INTEGER DEFAULT 0,
        email_date DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        carrier TEXT,
        delivery_state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error_code TEXT,
        accepted_at TEXT
      )`);
      old.close();

      const db = initDb(path);
      const columns = (db.prepare('PRAGMA table_info(status_events)').all() as { name: string }[]).map(c => c.name);
      expect(columns).toContain('expected_delivery');
    } finally {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
