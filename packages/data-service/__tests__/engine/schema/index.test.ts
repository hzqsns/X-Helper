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
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
  } finally { db.close(); }
});

it('rolls back failed v1 alterations and rejects newer databases', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA user_version=1; CREATE TABLE reminders(broken TEXT)');
    expect(() => initSchema(db)).toThrow();
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(db.prepare('PRAGMA table_info(bm_items)').all()).toEqual([]);
    db.exec('PRAGMA user_version=99');
    expect(() => initSchema(db)).toThrow('UNSUPPORTED_SCHEMA');
  } finally { db.close(); }
});
