import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { initSchema } from '../../../engine/schema';

it('upgrades v1 rows once and isolates identical reminder IDs across partitions', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE bm_items(partition_id TEXT, post_id TEXT, saved_at_ms INTEGER, status TEXT);
      INSERT INTO bm_items VALUES ('part_one','1',1,'unread');
      CREATE TABLE bm_tombstones(partition_id TEXT,post_id TEXT,deleted_at_ms INTEGER,mutation_id TEXT);
      INSERT INTO bm_tombstones VALUES ('part_one','2',5,'del');
      CREATE TABLE applied_mutations(partition_id TEXT, mutation_id TEXT,post_id TEXT,status TEXT,updated_rev INTEGER,applied_at_ms INTEGER);
      INSERT INTO applied_mutations VALUES ('part_one','old','2','read',1,1);
      CREATE TABLE reminders(reminder_id TEXT PRIMARY KEY,partition_id TEXT,post_id TEXT,due_at_ms INTEGER,
        state TEXT,reminder_rev INTEGER,updated_at_ms INTEGER);
      INSERT INTO reminders VALUES ('same','part_one','1',1,'due',1,1);`);
    initSchema(db);
    const id = db.prepare('SELECT save_id FROM bm_items').get()?.save_id;
    expect(id).toBeTruthy();
    const gone = db.prepare('SELECT save_id FROM applied_mutations').get()?.save_id;
    expect(gone).toMatch(/^gone_/);
    expect(db.prepare("SELECT save_id FROM deleted_mutations WHERE mutation_id='del'").get()?.save_id).toBe(gone);
    expect(db.prepare('SELECT save_id FROM reminders').get()?.save_id).toBe(id);
    db.exec("INSERT INTO reminders VALUES ('same','part_two','2',1,'due',1,1,'other')");
    initSchema(db);
    expect(db.prepare('SELECT save_id FROM bm_items').get()?.save_id).toBe(id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM reminders').get()?.n).toBe(2);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
  } finally { db.close(); }
});

it('upgrades v2 database to v3 without forging recall ownership or management grant and backfills valid month_day', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      PRAGMA user_version = 2;
      CREATE TABLE authority_ledger (
        partition_id TEXT PRIMARY KEY,
        display_handle TEXT NOT NULL,
        display_name TEXT NOT NULL,
        stable_account_id TEXT,
        mode TEXT NOT NULL,
        authority_epoch INTEGER NOT NULL,
        active_migration_id TEXT,
        migration_phase TEXT NOT NULL,
        footprint_state TEXT NOT NULL,
        daily_digest_enabled INTEGER NOT NULL,
        clear_epoch INTEGER NOT NULL,
        footprint_mutation_rev INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;
      INSERT INTO authority_ledger VALUES (
        'part_mori', 'mori', '@mori', 'acct_mori', 'SHARED_SQLITE', 2, NULL, 'IDLE', 'off', 1, 1, 0, 100
      );
      CREATE TABLE pairings (
        pairing_id TEXT PRIMARY KEY,
        profile_label TEXT NOT NULL,
        partition_id TEXT NOT NULL,
        stable_account_id TEXT,
        display_handle TEXT NOT NULL,
        session_epoch INTEGER NOT NULL,
        auth_rev INTEGER NOT NULL,
        capabilities_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER
      ) STRICT;
      INSERT INTO pairings VALUES (
        'pair_high_rev', 'Work Profile', 'part_mori', 'acct_mori', 'mori', 1, 9,
        '["read_search","manage_settings","import_delete"]', 100, NULL
      );
      CREATE TABLE tm_posts (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        author_handle TEXT NOT NULL,
        author_name TEXT NOT NULL,
        published_date TEXT NOT NULL,
        published_month TEXT NOT NULL,
        text TEXT NOT NULL,
        is_excerpt INTEGER NOT NULL,
        code_snippet TEXT,
        external_links_json TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (partition_id, post_id)
      ) STRICT;
      CREATE TABLE bm_tombstones (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        deleted_at_ms INTEGER NOT NULL,
        mutation_id TEXT NOT NULL,
        deleted_save_id TEXT,
        PRIMARY KEY (partition_id, post_id)
      ) STRICT;
      CREATE TABLE applied_mutations (
        partition_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_rev INTEGER NOT NULL,
        applied_at_ms INTEGER NOT NULL,
        save_id TEXT,
        PRIMARY KEY (partition_id, mutation_id)
      ) STRICT;
      CREATE TABLE reminders (
        reminder_id TEXT NOT NULL,
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        due_at_ms INTEGER NOT NULL,
        state TEXT NOT NULL,
        reminder_rev INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        save_id TEXT,
        PRIMARY KEY (partition_id, reminder_id)
      ) STRICT;
      CREATE TABLE bm_media_links (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        save_id TEXT,
        PRIMARY KEY (partition_id, post_id, sha256)
      ) STRICT;
      CREATE TABLE deleted_mutations (
        partition_id TEXT,
        mutation_id TEXT,
        post_id TEXT,
        save_id TEXT,
        deleted_at_ms INTEGER,
        PRIMARY KEY (partition_id, mutation_id)
      ) STRICT;
      INSERT INTO tm_posts VALUES (
        'part_mori', 'p_valid', 'mori', '@mori', '2024-02-29', '2024-02', 'Leap day post', 0, NULL, '[]', 'official_archive', 100
      );
      INSERT INTO tm_posts VALUES (
        'part_mori', 'p_bad_date', 'mori', '@mori', '2025-02-29', '2025-02', 'Non-leap invalid date', 0, NULL, '[]', 'web_passive', 100
      );
    `);

    initSchema(db);

    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
    const grantRow = db.prepare('SELECT auth_rev, recall_management_granted FROM pairings WHERE pairing_id = ?').get('pair_high_rev');
    expect(grantRow).toEqual({ auth_rev: 9, recall_management_granted: 0 });

    const ledgerRow = db.prepare('SELECT recall_json FROM authority_ledger WHERE partition_id = ?').get('part_mori');
    expect(ledgerRow).toEqual({ recall_json: null });

    const validPost = db
      .prepare('SELECT published_at_ms, author_account_id, month_day, published_year, meta_json FROM tm_posts WHERE post_id = ?')
      .get('p_valid');
    expect(validPost).toEqual({
      published_at_ms: null,
      author_account_id: null,
      month_day: '02-29',
      published_year: 2024,
      meta_json: null,
    });

    const badDatePost = db
      .prepare('SELECT published_at_ms, author_account_id, month_day, published_year FROM tm_posts WHERE post_id = ?')
      .get('p_bad_date');
    expect(badDatePost).toEqual({
      published_at_ms: null,
      author_account_id: null,
      month_day: null,
      published_year: null,
    });
  } finally {
    db.close();
  }
});

it('rolls back failed v2 -> v3 alterations and preserves original v2 database intact', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      PRAGMA user_version = 2;
      CREATE TABLE pairings (
        pairing_id TEXT PRIMARY KEY,
        recall_management_granted INTEGER
      ) STRICT;
      INSERT INTO pairings VALUES ('pair_keep', 0);
    `);
    expect(() => initSchema(db)).toThrow();
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
    expect(db.prepare('SELECT pairing_id FROM pairings').all()).toEqual([{ pairing_id: 'pair_keep' }]);
    expect(db.prepare('PRAGMA table_info(recall_host_state)').all()).toEqual([]);
  } finally {
    db.close();
  }
});

it('rolls back failed v1 alterations and rejects newer databases', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA user_version=1; CREATE TABLE reminders(broken TEXT)');
    expect(() => initSchema(db)).toThrow();
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(db.prepare('PRAGMA table_info(bm_items)').all()).toEqual([]);
    db.exec('PRAGMA user_version=4');
    expect(() => initSchema(db)).toThrow('UNSUPPORTED_SCHEMA');
    db.exec('PRAGMA user_version=99');
    expect(() => initSchema(db)).toThrow('UNSUPPORTED_SCHEMA');
  } finally { db.close(); }
});
