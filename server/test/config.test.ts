import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SqliteDb } from '../src/db/sqlite.ts';
import { BadRequest } from '../src/http/errors.ts';
import { EMPTY_CONFIG, findStorage, getConfig, parseConfig, saveConfig } from '../src/sync/config.ts';

async function makeDb(): Promise<SqliteDb> {
  const db = new SqliteDb(':memory:');
  await db.run('CREATE TABLE IF NOT EXISTS SyncMeta (Key TEXT NOT NULL PRIMARY KEY, Value TEXT NOT NULL) WITHOUT ROWID');
  return db;
}

const r2 = {
  id: 'AAA-1', kind: 'R2', bucket: 'media', endpoint: 'acc.r2.cloudflarestorage.com', region: 'auto', useHttp: false,
  forcePathStyle: true, accessMode: 'Worker', delivery: 'Hmac', hmacTtlSeconds: 21600, cacheControl: null, isDefaultStreaming: true,
};

test('parseConfig reads the MediaCenter payload', () => {
  const config = parseConfig({
    token: 'x',
    storages: [r2],
    workers: [{ id: 'w1', name: 'W', tokenHash: 'ABCDEF' }],
  }, 5);
  assert.equal(config.updatedAt, 5);
  assert.equal(config.storages[0]!.host, 'acc.r2.cloudflarestorage.com');
  assert.equal(config.storages[0]!.hmacTtlSeconds, 21600);
  assert.equal(config.workers[0]!.tokenHash, 'abcdef');
});

test('null endpoint/region mean AWS defaults', () => {
  const s3 = { ...r2, kind: 'S3', endpoint: null, region: null, isDefaultStreaming: false };
  const [s] = parseConfig({ storages: [s3], workers: [] }, 0).storages;
  assert.equal(s!.region, 'us-east-1');
  assert.equal(s!.host, 's3.us-east-1.amazonaws.com');
  const [a] = parseConfig({ storages: [{ ...s3, region: 'eu-west-1' }], workers: [] }, 0).storages;
  assert.equal(a!.host, 's3.eu-west-1.amazonaws.com');
  const [r] = parseConfig({ storages: [{ ...r2, endpoint: null, region: null }], workers: [] }, 0).storages;
  assert.equal(r!.region, 'auto');
});

test('endpoint scheme and trailing slash are stripped; bad items dropped', () => {
  const config = parseConfig({
    storages: [
      { ...r2, endpoint: 'HTTP://minio:9000/' },
      { ...r2, id: 'b', bucket: null },
      { ...r2, id: 'c', kind: 'GCS' },
      { ...r2, id: 'd', accessMode: 'None' },
      { ...r2, id: '' },
    ],
    workers: [{ id: 'w', name: '', tokenHash: 'h' }, { id: 'w2', name: 'n', tokenHash: 'h' }],
  }, 0);
  assert.equal(config.storages.length, 1);
  assert.equal(config.storages[0]!.host, 'minio:9000');
  assert.equal(config.workers.length, 1);
});

test('defaults: forcePathStyle true when missing, delivery Hmac, only first default kept', () => {
  const { forcePathStyle: _f, ...rest } = r2;
  const config = parseConfig({
    storages: [
      { ...rest, delivery: 'weird', hmacTtlSeconds: 1.5 },
      { ...r2, id: 'second' },
    ],
    workers: [],
  }, 0);
  assert.equal(config.storages[0]!.forcePathStyle, true);
  assert.equal(config.storages[0]!.delivery, 'Hmac');
  assert.equal(config.storages[0]!.hmacTtlSeconds, null);
  assert.deepEqual(config.storages.map(s => s.isDefaultStreaming), [true, false]);
});

test('parseConfig rejects malformed bodies', () => {
  for (const body of [null, [], {}, { storages: [] }, { storages: {}, workers: [] }]) {
    assert.throws(() => parseConfig(body, 0), BadRequest);
  }
});

test('save, cache for 30 s, invalidate on save, bad JSON -> empty', async () => {
  const db = await makeDb();
  assert.equal(await getConfig(db, 1000), EMPTY_CONFIG);
  const config = parseConfig({ storages: [r2], workers: [] }, 2000);
  await saveConfig(db, config);
  assert.deepEqual(await getConfig(db, 2000), config);

  await db.run("UPDATE SyncMeta SET Value = 'not json' WHERE Key = 'Config'");
  assert.deepEqual(await getConfig(db, 2000 + 29_999), config); // cached
  assert.equal(await getConfig(db, 2000 + 30_000), EMPTY_CONFIG);

  const other = await makeDb();
  assert.equal(await getConfig(other, 0), EMPTY_CONFIG);
});

test('findStorage: default and case-insensitive id', () => {
  const config = parseConfig({ storages: [{ ...r2, isDefaultStreaming: false }, { ...r2, id: 'Bb', isDefaultStreaming: true }], workers: [] }, 0);
  assert.equal(findStorage(config, null)!.id, 'Bb');
  assert.equal(findStorage(config, 'aaa-1')!.id, 'AAA-1');
  assert.equal(findStorage(config, 'zzz'), null);
  assert.equal(findStorage(EMPTY_CONFIG, null), null);
});
