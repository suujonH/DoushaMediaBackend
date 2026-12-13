import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DB_VERSION, ensureSchema, schemaStatements } from '../src/db/schema.ts';
import { SYNC_TABLES } from '../src/sync/tables.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';

for (const kind of DB_KINDS) {
  test(`schema creates all tables (${kind})`, async () => {
    const { db } = makeDeps({ kind });
    await ensureSchema(db);
    const names = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")).map(r => r.name);
    for (const t of Object.keys(SYNC_TABLES)) {
      assert.ok(names.includes(t), t);
      assert.ok(names.includes('Snap_' + t), 'Snap_' + t);
    }
    for (const t of ['SyncMeta', 'SyncLease', 'RemoteChange', 'User', 'Token', 'UserData', 'DisplayPreferences']) {
      assert.ok(names.includes(t), t);
    }
    const meta = Object.fromEntries((await db.all<{ Key: string; Value: string }>('SELECT Key, Value FROM SyncMeta')).map(r => [r.Key, r.Value]));
    assert.equal(meta.DbVersion, String(DB_VERSION));
    assert.equal(meta.AppliedSeq, '0');
    assert.equal(meta.SchemaVersion, '0');
    assert.equal(meta.CatalogVersion, '0');
    assert.equal(meta.LastSyncAt, '0');
    assert.match(meta.ServerId!, /^[0-9a-f]{32}$/);
  });

  test(`ensureSchema is idempotent and keeps values (${kind})`, async () => {
    const { db } = makeDeps({ kind });
    await ensureSchema(db);
    await db.run("UPDATE SyncMeta SET Value = '42' WHERE Key = 'AppliedSeq'");
    const id = (await db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'ServerId'"))!.Value;
    await ensureSchema(db);
    assert.equal((await db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'AppliedSeq'"))!.Value, '42');
    // Force a re-run with a fresh adapter-level cache miss: statements themselves must be re-runnable.
    await db.batch(schemaStatements().map(sql => ({ sql, params: [] })));
    assert.equal((await db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'ServerId'"))!.Value, id);
  });

  test(`synced tables have no foreign keys and a primary key (${kind})`, async () => {
    const { db } = makeDeps({ kind });
    await ensureSchema(db);
    const sql = (await db.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'File'"))[0]!.sql;
    assert.match(sql, /PRIMARY KEY \("Sha256"\)\) WITHOUT ROWID/);
    assert.doesNotMatch(sql, /REFERENCES/);
    assert.equal((await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger'")).length, 0);
  });
}

test('ensureSchema retries after a failure', async () => {
  const deps = makeDeps({ kind: 'd1' });
  deps.fake!.failBatchAt = 1;
  await assert.rejects(ensureSchema(deps.db));
  await ensureSchema(deps.db);
  const row = await deps.db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'DbVersion'");
  assert.equal(row?.Value, String(DB_VERSION));
});
