import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stmt } from '../src/db/db.ts';
import { D1_MAX_PARAMS } from './support/fakeD1.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';

for (const kind of DB_KINDS) {
  test(`${kind}: run/all/first`, async () => {
    const { db } = makeDeps({ kind });
    await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
    assert.equal((await db.run('INSERT INTO t VALUES (?, ?)', 1, 'a')).changes, 1);
    await db.run('INSERT INTO t VALUES (?, ?)', 2, null);
    const rows = await db.all<{ id: number; name: string | null }>('SELECT * FROM t ORDER BY id');
    assert.deepEqual(rows, [{ id: 1, name: 'a' }, { id: 2, name: null }]);
    assert.deepEqual(await db.first('SELECT name FROM t WHERE id = ?', 1), { name: 'a' });
    assert.equal(await db.first('SELECT name FROM t WHERE id = ?', 9), null);
  });

  test(`${kind}: batch is atomic and empty batch is []`, async () => {
    const { db } = makeDeps({ kind });
    assert.deepEqual(await db.batch([]), []);
    await db.run('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const res = await db.batch([stmt('INSERT INTO t VALUES (?)', 1), stmt('INSERT INTO t VALUES (?)', 2), stmt('SELECT * FROM t')]);
    assert.deepEqual(res.map(r => r.changes), [1, 1, 0]);
    await assert.rejects(db.batch([stmt('INSERT INTO t VALUES (?)', 3), stmt('INSERT INTO t VALUES (?)', 1)]));
    assert.equal((await db.all('SELECT * FROM t')).length, 2);
  });
}

test('d1: limits enforced', async () => {
  const { db } = makeDeps({ kind: 'd1' });
  await db.run('CREATE TABLE t (v TEXT)');
  const many = new Array(D1_MAX_PARAMS + 1).fill(1);
  await assert.rejects(db.run('SELECT ' + many.map(() => '?').join(','), ...many), /too many SQL variables/);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', 'x'.repeat(2_000_001)), /too big/);
  await assert.rejects(db.run('SELECT ' + '1,'.repeat(60_000) + '1'), /too long/);
  await assert.rejects(db.run('INSERT INTO t VALUES (?)', true as unknown as number), /type/);
});

test('d1: batch counters and injected failure rolls back', async () => {
  const deps = makeDeps({ kind: 'd1' });
  const fake = deps.fake!;
  await deps.db.run('CREATE TABLE t (id INTEGER)');
  await deps.db.batch([stmt('INSERT INTO t VALUES (1)'), stmt('INSERT INTO t VALUES (2)')]);
  assert.equal(fake.batchCalls, 1);
  assert.equal(fake.maxBatchStatements, 2);
  fake.failBatchAt = 2;
  await assert.rejects(deps.db.batch([stmt('INSERT INTO t VALUES (3)')]), /injected failure/);
  assert.equal((await deps.db.all('SELECT * FROM t')).length, 2);
  assert.ok(fake.statementCount >= 4);
});

test('makeDeps defaults', async () => {
  const deps = makeDeps();
  assert.equal(deps.secret('ADMIN_SECRET'), 'test-admin');
  assert.equal(makeDeps({ adminSecret: null }).secret('ADMIN_SECRET'), undefined);
  assert.equal(deps.now(), 1_700_000_000_000);
  await assert.rejects(deps.fetch(new Request('https://x.test/')), /unexpected fetch/);
  assert.equal(deps.fetchLog.length, 1);
});
