import type { Db, Stmt } from './db.ts';
import { stmt } from './db.ts';
import { SYNC_TABLES, q } from '../sync/tables.ts';
import { randomUuidN } from '../util/crypto.ts';

export const DB_VERSION = 1;

// No types, no foreign keys, no triggers on synced tables: rows may arrive before the rows they reference.
export function schemaStatements(): string[] {
  const out: string[] = [];
  for (const [name, def] of Object.entries(SYNC_TABLES)) {
    const cols = def.columns.map(q).join(', ');
    const key = def.key.map(q).join(', ');
    out.push(`CREATE TABLE IF NOT EXISTS ${q(name)} (${cols}, PRIMARY KEY (${key})) WITHOUT ROWID`);
    out.push(`CREATE TABLE IF NOT EXISTS ${q('Snap_' + name)} (${cols})`);
  }
  out.push(
    'CREATE TABLE IF NOT EXISTS SyncMeta (Key TEXT NOT NULL PRIMARY KEY, Value TEXT NOT NULL) WITHOUT ROWID',
    'CREATE TABLE IF NOT EXISTS SyncLease (Id INTEGER NOT NULL PRIMARY KEY CHECK (Id = 1), CenterId TEXT NOT NULL, Token TEXT NOT NULL, ExpiresAt INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS RemoteChange (Seq INTEGER PRIMARY KEY AUTOINCREMENT, TableName TEXT NOT NULL, RowKey TEXT NOT NULL, Op TEXT NOT NULL, Row TEXT, CreatedAt INTEGER NOT NULL)',
    'CREATE UNIQUE INDEX IF NOT EXISTS RemoteChange_Key ON RemoteChange (TableName, RowKey)',
    // Token has no foreign key to User; deleting a user deletes its tokens in code.
    `CREATE TABLE IF NOT EXISTS User (
      Id TEXT NOT NULL PRIMARY KEY, Name TEXT NOT NULL UNIQUE COLLATE NOCASE, PasswordHash TEXT,
      IsAdmin INTEGER NOT NULL, CreatedAt INTEGER NOT NULL, LastLoginAt INTEGER, LastActivityAt INTEGER) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS Token (
      Token TEXT NOT NULL PRIMARY KEY, UserId TEXT NOT NULL,
      DeviceId TEXT, DeviceName TEXT, Client TEXT, AppVersion TEXT, CreatedAt INTEGER NOT NULL, LastSeenAt INTEGER NOT NULL) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS UserData (
      UserId TEXT NOT NULL, ItemId TEXT NOT NULL, PositionTicks INTEGER NOT NULL DEFAULT 0, PlayCount INTEGER NOT NULL DEFAULT 0,
      Played INTEGER NOT NULL DEFAULT 0, IsFavorite INTEGER NOT NULL DEFAULT 0, LastPlayedAt INTEGER,
      PRIMARY KEY (UserId, ItemId)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS DisplayPreferences (
      UserId TEXT NOT NULL, PrefId TEXT NOT NULL, Client TEXT NOT NULL, Json TEXT NOT NULL,
      PRIMARY KEY (UserId, PrefId, Client)) WITHOUT ROWID`,
  );
  return out;
}

const ready = new WeakMap<Db, Promise<void>>();

export function ensureSchema(db: Db): Promise<void> {
  let p = ready.get(db);
  if (!p) {
    p = run(db).catch(e => {
      ready.delete(db);
      throw e;
    });
    ready.set(db, p);
  }
  return p;
}

async function run(db: Db): Promise<void> {
  let needed = true;
  try {
    const row = await db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'DbVersion'");
    needed = !row || !(Number(row.Value) >= DB_VERSION);
  } catch {
    needed = true;
  }
  if (!needed) return;
  const insert = 'INSERT INTO SyncMeta (Key, Value) VALUES (?, ?) ON CONFLICT (Key) DO NOTHING';
  const stmts: Stmt[] = schemaStatements().map(s => stmt(s));
  stmts.push(
    stmt(insert, 'AppliedSeq', '0'),
    stmt(insert, 'SchemaVersion', '0'),
    stmt(insert, 'CatalogVersion', '0'),
    stmt(insert, 'LastSyncAt', '0'),
    stmt(insert, 'ServerId', randomUuidN()),
    stmt('INSERT INTO SyncMeta (Key, Value) VALUES (?, ?) ON CONFLICT (Key) DO UPDATE SET Value = excluded.Value', 'DbVersion', String(DB_VERSION)),
  );
  await db.batch(stmts);
}
