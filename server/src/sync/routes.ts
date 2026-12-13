// /sync/v1: the contract with MediaCenter (Sync/SyncClient.cs, SyncService.cs). Every response body is JSON.
import type { Db, SqlValue, Stmt } from '../db/db.ts';
import { stmt } from '../db/db.ts';
import type { Ctx, Handler } from '../http/context.ts';
import { BadRequest } from '../http/errors.ts';
import { readJson } from '../http/request.ts';
import { json } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { adminAuth } from './auth.ts';
import { deleteStatements, groupBatches, insertStatements, parseChanges, parseRows, upsertStatements } from './apply.ts';
import type { Change } from './apply.ts';
import { parseConfig, saveConfig } from './config.ts';
import { acquireLease, requireLease } from './lease.ts';
import { SYNC_SCHEMA_VERSION, SYNC_TABLES, q } from './tables.ts';

const MAX_PUSH_CHANGES = 2000;
const REMOTE_PAGE = 500;

type Obj = Record<string, unknown>;

function asObject(body: unknown): Obj {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('请求体格式错误');
  return body as Obj;
}

function nonNegInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new BadRequest(`${name} 格式错误`);
  return value;
}

async function readMeta(db: Db, ...keys: string[]): Promise<Record<string, string>> {
  const rows = await db.all<{ Key: string; Value: string }>(
    `SELECT Key, Value FROM SyncMeta WHERE Key IN (${keys.map(() => '?').join(', ')})`, ...keys);
  const out: Record<string, string> = {};
  for (const r of rows) out[r.Key] = r.Value;
  return out;
}

const metaNumber = (meta: Record<string, string>, key: string): number => {
  const n = Number(meta[key] ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const setMeta = (key: string, value: string | number): Stmt =>
  stmt('UPDATE SyncMeta SET Value = ? WHERE Key = ?', String(value), key);

const bumpCatalog = (): Stmt =>
  stmt("UPDATE SyncMeta SET Value = CAST(CAST(Value AS INTEGER) + 1 AS TEXT) WHERE Key = 'CatalogVersion'");

async function runBatches(db: Db, stmts: Stmt[], tail: Stmt[]): Promise<void> {
  const groups = groupBatches(stmts);
  if (groups.length === 0) groups.push([]);
  groups[groups.length - 1]!.push(...tail);
  for (const group of groups) await db.batch(group);
}

async function lease(ctx: Ctx): Promise<Response> {
  const body = asObject(await readJson(ctx.req));
  const { centerId, token } = body;
  if (typeof centerId !== 'string' || centerId.length < 1 || centerId.length > 200) throw new BadRequest('centerId 格式错误');
  if (token !== undefined && token !== null && typeof token !== 'string') throw new BadRequest('token 格式错误');
  const now = ctx.deps.now();
  const result = await acquireLease(ctx.deps.db, centerId, token ?? null, now);
  if (!result.ok) return json({ holder: result.holder, expiresAt: result.expiresAt }, 409);
  const meta = await readMeta(ctx.deps.db, 'AppliedSeq', 'SchemaVersion');
  return json({
    token: result.token,
    expiresAt: result.expiresAt,
    appliedSeq: metaNumber(meta, 'AppliedSeq'),
    schemaVersion: metaNumber(meta, 'SchemaVersion'),
  });
}

async function push(ctx: Ctx): Promise<Response> {
  const { db } = ctx.deps;
  const now = ctx.deps.now();
  const body = asObject(await readJson(ctx.req));
  await requireLease(db, body.token, now);
  const baseSeq = nonNegInt(body.baseSeq, 'baseSeq');
  const upToSeq = nonNegInt(body.upToSeq, 'upToSeq');
  if (!Array.isArray(body.changes)) throw new BadRequest('changes 格式错误');
  if (body.changes.length > MAX_PUSH_CHANGES) throw new BadRequest('changes 过多');
  if (upToSeq < baseSeq) throw new BadRequest('upToSeq 不能小于 baseSeq');

  const applied = metaNumber(await readMeta(db, 'AppliedSeq'), 'AppliedSeq');
  if (applied !== baseSeq) return json({ appliedSeq: applied }, 412);

  const changes = parseChanges(body.changes);
  const byTable = (op: 'U' | 'D', table: string): Change[] => changes.filter(c => c.op === op && c.table === table);
  const stmts: Stmt[] = [];
  for (const table of Object.keys(SYNC_TABLES)) {
    const deletes = byTable('D', table);
    if (deletes.length > 0) stmts.push(...deleteStatements(table, deletes.map(c => c.key as SqlValue[])));
  }
  for (const table of Object.keys(SYNC_TABLES)) {
    const upserts = byTable('U', table);
    if (upserts.length > 0) stmts.push(...upsertStatements(table, upserts.map(c => c.row!)));
  }
  // Only the last batch records AppliedSeq: a failure midway is retried with the same baseSeq (all statements are idempotent).
  await runBatches(db, stmts, [setMeta('AppliedSeq', upToSeq), bumpCatalog(), setMeta('LastSyncAt', now)]);
  return json({ appliedSeq: upToSeq });
}

async function snapshot(ctx: Ctx): Promise<Response> {
  const { db } = ctx.deps;
  const now = ctx.deps.now();
  const body = asObject(await readJson(ctx.req));
  await requireLease(db, body.token, now);
  const part = nonNegInt(body.part, 'part');
  if (typeof body.last !== 'boolean') throw new BadRequest('last 格式错误');
  const upToSeq = nonNegInt(body.upToSeq, 'upToSeq');
  const tables = asObject(body.tables);
  const parsed = Object.entries(tables).map(([table, rows]) => [table, parseRows(table, rows)] as const);

  const stmts: Stmt[] = [];
  if (part === 0) {
    for (const table of Object.keys(SYNC_TABLES)) stmts.push(stmt(`DELETE FROM ${q('Snap_' + table)}`));
    stmts.push(stmt("INSERT INTO SyncMeta (Key, Value) VALUES ('SnapshotNext', '0') ON CONFLICT (Key) DO UPDATE SET Value = '0'"));
  } else {
    const meta = await readMeta(db, 'SnapshotNext');
    if (meta.SnapshotNext === undefined || Number(meta.SnapshotNext) !== part) throw new BadRequest('快照分片顺序错误');
  }
  for (const [table, rows] of parsed) {
    if (rows.length > 0) stmts.push(...insertStatements('Snap_' + table, SYNC_TABLES[table]!.columns, rows));
  }
  await runBatches(db, stmts, [setMeta('SnapshotNext', part + 1)]);

  if (body.last) {
    // Swap in one atomic batch so readers never see a half-empty catalog.
    const swap: Stmt[] = [];
    for (const [table, def] of Object.entries(SYNC_TABLES)) {
      const cols = def.columns.map(q).join(', ');
      swap.push(
        stmt(`DELETE FROM ${q(table)}`),
        stmt(`INSERT OR REPLACE INTO ${q(table)} (${cols}) SELECT ${cols} FROM ${q('Snap_' + table)}`),
        stmt(`DELETE FROM ${q('Snap_' + table)}`),
      );
    }
    swap.push(
      setMeta('AppliedSeq', upToSeq),
      setMeta('SchemaVersion', SYNC_SCHEMA_VERSION),
      bumpCatalog(),
      setMeta('LastSyncAt', now),
      stmt("DELETE FROM SyncMeta WHERE Key = 'SnapshotNext'"),
    );
    await db.batch(swap);
  }
  const applied = metaNumber(await readMeta(db, 'AppliedSeq'), 'AppliedSeq');
  return json({ appliedSeq: applied });
}

async function remoteChanges(ctx: Ctx): Promise<Response> {
  const { db } = ctx.deps;
  await requireLease(db, ctx.query.get('token'), ctx.deps.now());
  const afterText = ctx.query.get('after');
  let after = 0;
  if (afterText !== null) {
    if (!/^\d{1,15}$/.test(afterText)) throw new BadRequest('after 格式错误');
    after = Number(afterText);
  }
  const rows = await db.all<{ Seq: number; TableName: string; RowKey: string; Op: string; Row: string | null }>(
    'SELECT Seq, TableName, RowKey, Op, Row FROM RemoteChange WHERE Seq > ? ORDER BY Seq LIMIT ?', after, REMOTE_PAGE);
  const changes = rows.map(r => ({
    seq: Number(r.Seq),
    table: r.TableName,
    key: JSON.parse(r.RowKey) as unknown,
    op: r.Op,
    row: r.Row ? (JSON.parse(r.Row) as unknown) : null,
  }));
  return json({ changes, lastSeq: changes.length > 0 ? changes[changes.length - 1]!.seq : after });
}

async function ack(ctx: Ctx): Promise<Response> {
  const { db } = ctx.deps;
  const body = asObject(await readJson(ctx.req));
  await requireLease(db, body.token, ctx.deps.now());
  const seq = nonNegInt(body.seq, 'seq');
  await db.run('DELETE FROM RemoteChange WHERE Seq <= ?', seq);
  return json({});
}

async function putConfig(ctx: Ctx): Promise<Response> {
  const { db } = ctx.deps;
  const now = ctx.deps.now();
  const body = asObject(await readJson(ctx.req));
  await requireLease(db, body.token, now);
  await saveConfig(db, parseConfig(body, now));
  return json({});
}

export function registerSyncRoutes(router: Router<Handler>): void {
  router.add('POST', '/sync/v1/lease', adminAuth(lease));
  router.add('POST', '/sync/v1/push', adminAuth(push));
  router.add('POST', '/sync/v1/snapshot', adminAuth(snapshot));
  router.add('GET', '/sync/v1/remote-changes', adminAuth(remoteChanges));
  router.add('POST', '/sync/v1/ack', adminAuth(ack));
  router.add('PUT', '/sync/v1/config', adminAuth(putConfig));
}
