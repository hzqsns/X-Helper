import type { DatabaseSync } from 'node:sqlite';
import { parseGregorianDate } from '@xh/domain/timeline';

export function initSchema(db: DatabaseSync) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (Number(version) > 3) throw new Error('UNSUPPORTED_SCHEMA');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS authority_ledger (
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

      CREATE TABLE IF NOT EXISTS pairings (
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

      CREATE TABLE IF NOT EXISTS bm_items (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        author_handle TEXT NOT NULL,
        author_name TEXT NOT NULL,
        published_date TEXT NOT NULL,
        text TEXT NOT NULL,
        is_excerpt INTEGER NOT NULL,
        code_snippet TEXT,
        external_links_json TEXT NOT NULL,
        media_sha256s_json TEXT NOT NULL,
        saved_date TEXT NOT NULL,
        saved_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL,
        status_updated_at_ms INTEGER NOT NULL,
        updated_rev INTEGER NOT NULL,
        last_mutation_id TEXT NOT NULL,
        PRIMARY KEY (partition_id, post_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS bm_tombstones (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        deleted_at_ms INTEGER NOT NULL,
        mutation_id TEXT NOT NULL,
        PRIMARY KEY (partition_id, post_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS reminders (
        reminder_id TEXT PRIMARY KEY,
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        due_at_ms INTEGER NOT NULL,
        state TEXT NOT NULL,
        reminder_rev INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS fh_entries (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        author_handle TEXT NOT NULL,
        author_name TEXT NOT NULL,
        published_date TEXT NOT NULL,
        text TEXT NOT NULL,
        is_excerpt INTEGER NOT NULL,
        external_links_json TEXT NOT NULL,
        seen_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        clear_epoch INTEGER NOT NULL,
        PRIMARY KEY (partition_id, post_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS tm_posts (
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

      CREATE TABLE IF NOT EXISTS media_assets (
        sha256 TEXT PRIMARY KEY,
        ext TEXT NOT NULL,
        tier TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        ref_count INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS bm_media_links (
        partition_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        PRIMARY KEY (partition_id, post_id, sha256)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS applied_mutations (
        partition_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        post_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_rev INTEGER NOT NULL,
        applied_at_ms INTEGER NOT NULL,
        PRIMARY KEY (partition_id, mutation_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS migration_staging (
        partition_id TEXT PRIMARY KEY,
        migration_id TEXT NOT NULL,
        from_epoch INTEGER NOT NULL,
        bundle_json TEXT NOT NULL,
        bundle_sha256 TEXT NOT NULL,
        staged_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS committed_migrations (
        partition_id TEXT NOT NULL,
        migration_id TEXT NOT NULL,
        committed_epoch INTEGER NOT NULL,
        committed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (partition_id, migration_id)
      ) STRICT;

      CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(
        partition_id UNINDEXED,
        post_id UNINDEXED,
        text,
        tokenize = 'trigram'
      );
      CREATE TABLE IF NOT EXISTS media_parts (
        partition_id TEXT NOT NULL, migration_id TEXT NOT NULL, save_id TEXT NOT NULL,
        sha TEXT NOT NULL, part INTEGER NOT NULL, total INTEGER NOT NULL, content BLOB NOT NULL,
        PRIMARY KEY (partition_id, migration_id, save_id, sha, part)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS transfer_parts (
        partition_id TEXT NOT NULL, migration_id TEXT NOT NULL, part INTEGER NOT NULL,
        digest TEXT NOT NULL, total INTEGER NOT NULL, sha TEXT NOT NULL, content BLOB NOT NULL,
        PRIMARY KEY (partition_id, migration_id, part)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS migration_sessions (
        partition_id TEXT NOT NULL, migration_id TEXT NOT NULL,
        pairing_id TEXT NOT NULL, direction TEXT NOT NULL, epoch INTEGER,
        PRIMARY KEY (partition_id, migration_id)
      ) STRICT;

    `);
    if (Number(version) < 2) {
      db.exec(`
        ALTER TABLE bm_items ADD COLUMN save_id TEXT;
        UPDATE bm_items SET save_id = 'legacy_' || lower(hex(randomblob(16)));
        ALTER TABLE bm_tombstones ADD COLUMN deleted_save_id TEXT;
        UPDATE bm_tombstones SET deleted_save_id = 'gone_' || lower(hex(randomblob(16)));
        ALTER TABLE applied_mutations ADD COLUMN save_id TEXT;
        ALTER TABLE reminders RENAME TO reminders_v1;
        CREATE TABLE reminders (
          reminder_id TEXT NOT NULL, partition_id TEXT NOT NULL, post_id TEXT NOT NULL,
          due_at_ms INTEGER NOT NULL, state TEXT NOT NULL, reminder_rev INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL, save_id TEXT,
          PRIMARY KEY (partition_id, reminder_id)
        ) STRICT;
        INSERT INTO reminders SELECT *, NULL FROM reminders_v1;
        DROP TABLE reminders_v1;
        ALTER TABLE bm_media_links ADD COLUMN save_id TEXT;
        CREATE TABLE deleted_mutations (partition_id TEXT, mutation_id TEXT, post_id TEXT, save_id TEXT, deleted_at_ms INTEGER,
          PRIMARY KEY (partition_id, mutation_id)) STRICT;
      `);
      for (const table of ['applied_mutations', 'reminders', 'bm_media_links']) {
        db.exec(`UPDATE ${table} SET save_id = (SELECT save_id FROM bm_items b
          WHERE b.partition_id = ${table}.partition_id AND b.post_id = ${table}.post_id)`);
      }
      db.exec('PRAGMA user_version = 2');
    }
    // Supplement v2 without changing the positional seven-column receipt format.
    db.exec(`
      CREATE TABLE IF NOT EXISTS state_mutations (partition_id TEXT, mutation_id TEXT,
        PRIMARY KEY (partition_id, mutation_id)) STRICT;
      INSERT OR IGNORE INTO deleted_mutations
        SELECT partition_id, mutation_id, post_id, deleted_save_id, deleted_at_ms FROM bm_tombstones;
      UPDATE applied_mutations SET save_id=COALESCE(
        (SELECT deleted_save_id FROM bm_tombstones t WHERE t.partition_id=applied_mutations.partition_id
          AND t.post_id=applied_mutations.post_id), 'gone_' || lower(hex(randomblob(16)))) WHERE save_id IS NULL;
      UPDATE reminders SET state='cancelled', save_id='gone_' || lower(hex(randomblob(16))) WHERE save_id IS NULL;
      DELETE FROM bm_media_links WHERE save_id IS NULL;
    `);
    if (Number(version) < 3) {
      db.exec(`
        ALTER TABLE authority_ledger ADD COLUMN recall_json TEXT;
        ALTER TABLE pairings ADD COLUMN recall_management_granted INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tm_posts ADD COLUMN published_at_ms INTEGER;
        ALTER TABLE tm_posts ADD COLUMN author_account_id TEXT;
        ALTER TABLE tm_posts ADD COLUMN month_day TEXT;
        ALTER TABLE tm_posts ADD COLUMN published_year INTEGER;
        ALTER TABLE tm_posts ADD COLUMN meta_json TEXT;
      `);
      const existingTimelineRows = db
        .prepare('SELECT partition_id, post_id, published_date FROM tm_posts')
        .all() as Array<{ partition_id: string; post_id: string; published_date: string }>;
      if (existingTimelineRows.length > 0) {
        const backfill = db.prepare(
          'UPDATE tm_posts SET month_day = ?, published_year = ? WHERE partition_id = ? AND post_id = ?',
        );
        for (const row of existingTimelineRows) {
          const parsed = parseGregorianDate(String(row.published_date ?? ''));
          if (parsed) {
            backfill.run(parsed.monthDay, parsed.year, row.partition_id, row.post_id);
          }
        }
      }
      db.exec('PRAGMA user_version = 3');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS recall_host_state (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        host_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS recall_mutations (
        partition_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        recall_rev INTEGER NOT NULL,
        applied_at_ms INTEGER NOT NULL,
        PRIMARY KEY (partition_id, mutation_id)
      ) STRICT;
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS tm_recent ON tm_posts(partition_id, updated_at_ms DESC, post_id DESC);
      CREATE INDEX IF NOT EXISTS tm_month ON tm_posts(partition_id, published_month);
      CREATE INDEX IF NOT EXISTS tm_recall_md ON tm_posts(partition_id, month_day, published_year DESC, published_at_ms ASC, post_id ASC);
      CREATE INDEX IF NOT EXISTS fh_recent ON fh_entries(partition_id, clear_epoch, seen_at_ms DESC, post_id DESC);
      CREATE INDEX IF NOT EXISTS bm_recent ON bm_items(partition_id, saved_at_ms DESC, post_id DESC);
      CREATE INDEX IF NOT EXISTS bm_unread ON bm_items(partition_id, saved_at_ms DESC, post_id DESC) WHERE status='unread';
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
