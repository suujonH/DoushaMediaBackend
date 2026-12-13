import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Db, Row, Stmt } from '../src/db/db.ts';
import { BadRequest } from '../src/http/errors.ts';
import { SYNC_TABLES, q } from '../src/sync/tables.ts';
import {
  deleteStatements, groupBatches, insertStatements, MAX_BATCH_BYTES, MAX_PARAM_BYTES, parseChanges, parseRows, upsertStatements,
} from '../src/sync/apply.ts';
import { D1_MAX_PARAMS } from './support/fakeD1.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';

// Same DDL as schema.ts produces for the sync tables (kept local so this test does not depend on schema.ts).
async function createTables(db: Db): Promise<void> {
  const stmts: Stmt[] = [];
  for (const [name, def] of Object.entries(SYNC_TABLES)) {
    const cols = def.columns.map(q).join(', ');
    stmts.push({ sql: `CREATE TABLE IF NOT EXISTS ${q(name)} (${cols}, PRIMARY KEY (${def.key.map(q).join(', ')})) WITHOUT ROWID`, params: [] });
    stmts.push({ sql: `CREATE TABLE IF NOT EXISTS ${q('Snap_' + name)} (${cols})`, params: [] });
  }
  await db.batch(stmts);
}

const fileRow = (n: number, extra: Partial<Row> = {}): Row => ({
  Sha256: 'sha' + String(n).padStart(6, '0'), Uid: 'uid' + n, Size: n * 10, LastModified: 1_700_000_000_000 + n, Mime: 'video/mp4', OutputId: null, ...extra,
});

test('parseChanges accepts what MediaCenter sends', () => {
  assert.deepEqual(parseChanges([]), []);
  const changes = parseChanges([
    { table: 'File', key: ['abc'], op: 'U', row: { Sha256: 'abc', Uid: 'u', Size: 5, LastModified: 1.5, Mime: null, OutputId: null, Extra: 'x' } },
    { table: 'AudioInfo', key: ['abc', 2], op: 'D', row: null },
    { table: 'File', key: ['gone'], op: 'D', row: { Sha256: 'ignored' } },
    { table: 'ImageInfo', key: ['i'], op: 'U', row: { Sha256: 'i', HasAlpha: true, Format: 'png' } },
  ]);
  assert.equal(changes.length, 4);
  assert.deepEqual(Object.keys(changes[0]!.row!), [...SYNC_TABLES.File!.columns]);
  assert.equal(changes[0]!.row!.Size, 5);
  assert.equal(changes[0]!.row!.LastModified, 1.5);
  assert.equal(changes[0]!.row!.Extra, undefined);
  assert.equal(changes[1]!.row, null);
  assert.equal(changes[2]!.row, null);
  assert.equal(changes[3]!.row!.HasAlpha, 1);
  assert.equal(changes[3]!.row!.Width, null);
});

test('parseChanges rejects malformed input with the 1-based index', () => {
  const bad = (value: unknown, text: string) =>
    assert.throws(() => parseChanges(value), (e: unknown) => e instanceof BadRequest && e.status === 400 && e.message === text);
  assert.throws(() => parseChanges({}), BadRequest);
  assert.throws(() => parseChanges(null), BadRequest);
  const ok = { table: 'File', key: ['a'], op: 'D', row: null };
  bad([ok, 5], '第 2 条变更格式错误');
  bad([{ ...ok, table: 'Nope' }], '第 1 条变更格式错误');
  bad([{ ...ok, table: '__proto__' }], '第 1 条变更格式错误');
  bad([{ ...ok, key: [] }], '第 1 条变更格式错误');
  bad([{ ...ok, key: ['a', 'b'] }], '第 1 条变更格式错误');
  bad([{ ...ok, key: [null] }], '第 1 条变更格式错误');
  bad([{ ...ok, key: [{}] }], '第 1 条变更格式错误');
  bad([{ ...ok, op: 'X' }], '第 1 条变更格式错误');
  bad([{ ...ok, op: 'U', row: null }], '第 1 条变更格式错误');
  bad([{ ...ok, op: 'U', row: [] }], '第 1 条变更格式错误');
  bad([{ ...ok, op: 'U', row: { Sha256: 'a', Uid: {} } }], '第 1 条变更格式错误');
  bad([{ ...ok, op: 'U', row: { Uid: 'x' } }], '第 1 条变更格式错误'); // key column null
});

test('parseRows', () => {
  assert.deepEqual(parseRows('File', []), []);
  const rows = parseRows('File', [{ Sha256: 'a', Size: 1 }, { Sha256: 'b', Size: null }]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.Uid, null);
  assert.throws(() => parseRows('Nope', []), (e: unknown) => e instanceof BadRequest && e.message === '未知的表 Nope');
  assert.throws(() => parseRows('File', {}), BadRequest);
  assert.throws(() => parseRows('File', [{ Sha256: 'a' }, 'x']), (e: unknown) => e instanceof BadRequest && e.message === 'File 的第 2 行格式错误');
  assert.throws(() => parseRows('File', [{ Uid: 'a' }]), BadRequest);
});

test('statement shapes: one bound parameter, chunking by bytes', () => {
  const rows = Array.from({ length: 50 }, (_, i) => fileRow(i));
  const one = upsertStatements('File', rows);
  assert.equal(one.length, 1);
  assert.equal(one[0]!.params.length, 1);
  assert.match(one[0]!.sql, /ON CONFLICT \("Sha256"\) DO UPDATE SET "Uid" = excluded\."Uid"/);
  assert.deepEqual(JSON.parse(one[0]!.params[0] as string), rows);
  const many = upsertStatements('File', rows, 600);
  assert.ok(many.length > 1);
  assert.deepEqual(many.flatMap(s => JSON.parse(s.params[0] as string) as Row[]), rows);
  for (const s of many) assert.ok(new TextEncoder().encode(s.params[0] as string).length <= 600);
  // oversized single row becomes its own chunk
  assert.equal(upsertStatements('File', rows.slice(0, 3), 10).length, 3);
  assert.deepEqual(upsertStatements('File', []), []);
  assert.deepEqual(deleteStatements('File', []), []);
  assert.match(deleteStatements('AudioInfo', [['a', 1]])[0]!.sql, /\("Sha256", "TrackIndex"\) IN \(SELECT json_extract\(value, '\$\[0\]'\), json_extract\(value, '\$\[1\]'\)/);
  assert.ok(MAX_PARAM_BYTES < MAX_BATCH_BYTES);
});

test('groupBatches', () => {
  const s = (n: number): Stmt => ({ sql: 'x', params: ['a'.repeat(n)] });
  assert.deepEqual(groupBatches([]), []);
  const groups = groupBatches([s(10), s(10), s(10), s(50), s(5)], 25);
  assert.deepEqual(groups.map(g => g.length), [2, 1, 1, 1]);
  assert.deepEqual(groups.flat().map(x => (x.params[0] as string).length), [10, 10, 10, 50, 5]);
  assert.equal(groupBatches([s(10), { sql: 'y', params: [] }], 1000).length, 1);
});

for (const kind of DB_KINDS) {
  test(`[${kind}] upsert inserts, updates, handles nulls and awkward text`, async () => {
    const deps = makeDeps({ kind });
    await createTables(deps.db);
    const tricky = 'He said "hi" \\ \n 中文 \u{1F600} $."x" \' ?';
    const rows = [fileRow(1, { Uid: tricky, Mime: null }), fileRow(2, { Size: 1.25 })];
    for (const batch of groupBatches(upsertStatements('File', rows))) await deps.db.batch(batch);
    let got = await deps.db.all<Row>('SELECT * FROM "File" ORDER BY "Sha256"');
    assert.deepEqual(got, rows);
    await deps.db.batch(upsertStatements('File', [fileRow(1, { Uid: 'new', Size: 99, OutputId: 'o1' })]));
    got = await deps.db.all<Row>('SELECT * FROM "File" ORDER BY "Sha256"');
    assert.equal(got.length, 2);
    assert.deepEqual(got[0], fileRow(1, { Uid: 'new', Size: 99, OutputId: 'o1' }));
  });

  test(`[${kind}] composite keys: upsert and delete (numeric key part)`, async () => {
    const deps = makeDeps({ kind });
    await createTables(deps.db);
    const audio = (sha: string, i: number): Row => parseRows('AudioInfo', [{ Sha256: sha, TrackIndex: i, Codec: 'aac', IsDefault: true }])[0]!;
    await deps.db.batch(upsertStatements('AudioInfo', [audio('a', 0), audio('a', 1), audio('b', 0)]));
    assert.equal((await deps.db.all('SELECT 1 FROM "AudioInfo"')).length, 3);
    await deps.db.batch(deleteStatements('AudioInfo', [['a', 1], ['zz', 0]]));
    const left = await deps.db.all<Row>('SELECT "Sha256", "TrackIndex", "IsDefault" FROM "AudioInfo" ORDER BY 1, 2');
    assert.deepEqual(left, [{ Sha256: 'a', TrackIndex: 0, IsDefault: 1 }, { Sha256: 'b', TrackIndex: 0, IsDefault: 1 }]);
    // MediaEdit has a 4-column key
    const edit = parseRows('MediaEdit', [{ Sha256: 's', Stream: 'v', TrackIndex: 0, Field: 'Title', Value: 'x' }]);
    await deps.db.batch(upsertStatements('MediaEdit', edit));
    await deps.db.batch(deleteStatements('MediaEdit', [['s', 'v', 0, 'Title']]));
    assert.equal((await deps.db.all('SELECT 1 FROM "MediaEdit"')).length, 0);
  });

  test(`[${kind}] a coalesced push (D then U, one table per op) applies in order`, async () => {
    const deps = makeDeps({ kind });
    await createTables(deps.db);
    await deps.db.batch(upsertStatements('File', [fileRow(1), fileRow(2), fileRow(3)]));
    const changes = parseChanges([
      { table: 'File', key: [fileRow(1).Sha256], op: 'D', row: null },
      { table: 'File', key: [fileRow(2).Sha256], op: 'U', row: fileRow(2, { Size: 777 }) },
      { table: 'File', key: [fileRow(4).Sha256], op: 'U', row: fileRow(4) },
    ]);
    const stmts = [
      ...deleteStatements('File', changes.filter(c => c.op === 'D').map(c => c.key)),
      ...upsertStatements('File', changes.filter(c => c.op === 'U').map(c => c.row!)),
    ];
    for (const batch of groupBatches(stmts)) await deps.db.batch(batch);
    const got = await deps.db.all<Row>('SELECT "Sha256", "Size" FROM "File" ORDER BY 1');
    assert.deepEqual(got.map(r => r.Sha256), ['sha000002', 'sha000003', 'sha000004']);
    assert.equal(got[0]!.Size, 777);
  });

  test(`[${kind}] staging insert (snapshot part) leaves the real table alone`, async () => {
    const deps = makeDeps({ kind });
    await createTables(deps.db);
    const rows = Array.from({ length: 500 }, (_, i) => fileRow(i));
    await deps.db.batch(insertStatements('Snap_File', SYNC_TABLES.File!.columns, rows));
    assert.equal((await deps.db.first<{ n: number }>('SELECT count(*) AS n FROM "Snap_File"'))!.n, 500);
    assert.equal((await deps.db.first<{ n: number }>('SELECT count(*) AS n FROM "File"'))!.n, 0);
    // empty snapshot part {tables:{}} produces no statements at all
    assert.deepEqual(insertStatements('Snap_File', SYNC_TABLES.File!.columns, []), []);
    assert.deepEqual(groupBatches([]), []);
  });

  test(`[${kind}] large payloads stay within D1 limits and apply completely`, async () => {
    const deps = makeDeps({ kind });
    await createTables(deps.db);
    // ~6 MB of rows: forces multiple chunks (900 KB) and multiple batches (4 MB)
    const filler = 'x'.repeat(2000);
    const rows = Array.from({ length: 3000 }, (_, i) => fileRow(i, { Uid: filler + i }));
    const stmts = upsertStatements('File', rows);
    assert.ok(stmts.length > 5);
    const batches = groupBatches(stmts);
    assert.ok(batches.length >= 2);
    const calls0 = deps.fake?.batchCalls ?? 0;
    for (const b of batches) await deps.db.batch(b);
    assert.equal((await deps.db.first<{ n: number }>('SELECT count(*) AS n FROM "File"'))!.n, 3000);
    if (deps.fake) {
      assert.equal(deps.fake.batchCalls - calls0, batches.length);
      assert.ok(deps.fake.maxBatchStatements >= Math.max(...batches.map(b => b.length)));
    }
    for (const s of stmts) assert.ok(s.params.length <= D1_MAX_PARAMS);
    const keys = rows.map(r => [r.Sha256!]);
    for (const b of groupBatches(deleteStatements('File', keys, 20_000))) await deps.db.batch(b);
    assert.equal((await deps.db.first<{ n: number }>('SELECT count(*) AS n FROM "File"'))!.n, 0);
  });

  test(`[${kind}] a failed later batch leaves earlier batches applied; retry converges`, async () => {
    const deps = makeDeps({ kind });
    await createTables(deps.db);
    const filler = 'y'.repeat(2000);
    const rows = Array.from({ length: 3000 }, (_, i) => fileRow(i, { Uid: filler + i }));
    const batches = groupBatches(upsertStatements('File', rows));
    assert.ok(batches.length >= 2);
    if (deps.fake) {
      const before = deps.fake.batchCalls;
      deps.fake.failBatchAt = before + 2;
      await assert.rejects(async () => { for (const b of batches) await deps.db.batch(b); });
      const partial = (await deps.db.first<{ n: number }>('SELECT count(*) AS n FROM "File"'))!.n;
      assert.ok(partial > 0 && partial < 3000);
    }
    for (const b of batches) await deps.db.batch(b); // idempotent re-push
    assert.equal((await deps.db.first<{ n: number }>('SELECT count(*) AS n FROM "File"'))!.n, 3000);
  });
}
