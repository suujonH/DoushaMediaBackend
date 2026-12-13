import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { ensureSchema } from '../src/db/schema.ts';
import { getConfig } from '../src/sync/config.ts';
import { LEASE_MS } from '../src/sync/lease.ts';
import { registerSyncRoutes } from '../src/sync/routes.ts';
import { SYNC_SCHEMA_VERSION } from '../src/sync/tables.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import type { DbKind, TestDeps } from './support/deps.ts';

const router = new Router<Handler>();
registerSyncRoutes(router);

interface Reply { status: number; body: any }

async function setup(kind: DbKind) {
  const deps = makeDeps({ kind });
  await ensureSchema(deps.db);
  const call = async (method: string, path: string, body?: unknown, auth: string | null = 'Bearer test-admin'): Promise<Reply> => {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = auth;
    if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
    const req = new Request('http://backend.test' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await dispatch(router, deps, req);
    assert.ok(res, 'route not found: ' + path);
    // C# SyncClient deserializes every 2xx body, so an empty body would throw there.
    const text = await res.text();
    assert.notEqual(text, '', `${method} ${path} returned an empty body`);
    return { status: res.status, body: JSON.parse(text) };
  };
  const lease = async (centerId = 'center-1', token: string | null = null) => {
    const r = await call('POST', '/sync/v1/lease', { centerId, token });
    assert.equal(r.status, 200);
    return r.body as { token: string; expiresAt: number; appliedSeq: number; schemaVersion: number };
  };
  return { deps, call, lease };
}

const count = async (deps: TestDeps, table: string): Promise<number> =>
  Number((await deps.db.first<{ n: number }>(`SELECT COUNT(*) AS n FROM "${table}"`))!.n);

// Representative rows as ChangeReader / JsonObject would serialize them (column names PascalCase, values may be numbers or strings).
const fileRow = (sha: string) => ({ Sha256: sha, Uid: 'u-' + sha, Size: 1234, LastModified: 1700000000000, Mime: 'video/mp4', OutputId: null });
const itemRow = (id: string) => ({
  Id: id, LibraryId: 'lib', ParentId: null, Kind: 'Movie', Name: '电影 ' + id, SortName: null, SortOrder: 0, Overview: null, Year: 2020,
  PremiereDate: null, OfficialRating: null, CommunityRating: 7.5, Genres: '["Drama"]', Studios: null, People: null, ProviderIds: null,
  DateCreated: 1, DateModified: 2, Number: null, StreamingStorageId: null,
});

for (const kind of DB_KINDS) {
  describe(`sync routes (${kind})`, () => {
    test('requires admin bearer on every route', async () => {
      const { call } = await setup(kind);
      for (const [m, p] of [['POST', '/sync/v1/lease'], ['POST', '/sync/v1/push'], ['POST', '/sync/v1/snapshot'],
        ['GET', '/sync/v1/remote-changes'], ['POST', '/sync/v1/ack'], ['PUT', '/sync/v1/config']] as const) {
        assert.equal((await call(m, p, m === 'GET' ? undefined : {}, null)).status, 401, p);
        assert.equal((await call(m, p, m === 'GET' ? undefined : {}, 'Bearer wrong')).status, 401, p);
      }
    });

    test('lease: fresh remote reports appliedSeq 0 and schemaVersion 0', async () => {
      const { deps, call } = await setup(kind);
      const r = await call('POST', '/sync/v1/lease', { centerId: 'c1', token: null });
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body).sort(), ['appliedSeq', 'expiresAt', 'schemaVersion', 'token']);
      assert.equal(r.body.appliedSeq, 0);
      assert.equal(r.body.schemaVersion, 0);
      assert.equal(r.body.expiresAt, deps.now() + LEASE_MS);
      assert.ok(typeof r.body.token === 'string' && r.body.token.length > 0);
    });

    test('lease: same center re-acquires with its token; other center gets 409 with holder body', async () => {
      const { call, lease } = await setup(kind);
      const a = await lease('c1');
      const again = await lease('c1', a.token);
      assert.equal(again.token, a.token);
      const other = await call('POST', '/sync/v1/lease', { centerId: 'c2', token: null });
      assert.equal(other.status, 409);
      assert.equal(other.body.holder, 'c1');
      assert.equal(typeof other.body.expiresAt, 'number');
    });

    test('lease: validates input', async () => {
      const { call } = await setup(kind);
      assert.equal((await call('POST', '/sync/v1/lease', {})).status, 400);
      assert.equal((await call('POST', '/sync/v1/lease', { centerId: '' })).status, 400);
      assert.equal((await call('POST', '/sync/v1/lease', { centerId: 'x', token: 5 })).status, 400);
      assert.equal((await call('POST', '/sync/v1/lease', { centerId: 'x' })).status, 200);
    });

    test('token routes answer 409 with holder when the token is wrong', async () => {
      const { call, lease } = await setup(kind);
      await lease('c1');
      for (const [m, p, b] of [
        ['POST', '/sync/v1/push', { token: 'bad', baseSeq: 0, upToSeq: 0, changes: [] }],
        ['POST', '/sync/v1/snapshot', { token: 'bad', part: 0, last: true, upToSeq: 0, tables: {} }],
        ['GET', '/sync/v1/remote-changes?after=0&token=bad', undefined],
        ['POST', '/sync/v1/ack', { token: 'bad', seq: 1 }],
        ['PUT', '/sync/v1/config', { token: 'bad', storages: [], workers: [] }],
      ] as const) {
        const r = await call(m, p, b);
        assert.equal(r.status, 409, p);
        assert.equal(r.body.holder, 'c1');
      }
    });

    test('replays the SyncClient shapes: empty snapshot, empty push, then a push of changes', async () => {
      const { deps, call, lease } = await setup(kind);
      const l = await lease();
      // SyncService: schemaVersion 0 -> snapshot {part:0,last:true,tables:{}}
      const snap = await call('POST', '/sync/v1/snapshot', { token: l.token, part: 0, last: true, upToSeq: 0, tables: {} });
      assert.equal(snap.status, 200);
      assert.deepEqual(snap.body, { appliedSeq: 0 });
      const l2 = await lease('center-1', l.token);
      assert.equal(l2.schemaVersion, SYNC_SCHEMA_VERSION);
      assert.equal(l2.appliedSeq, 0);
      // Empty push (ChangeLog only held non-synced tables)
      const empty = await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 0, upToSeq: 7, changes: [] });
      assert.deepEqual(empty.body, { appliedSeq: 7 });
      // Real push
      const sha = 'a'.repeat(64);
      const p = await call('POST', '/sync/v1/push', {
        token: l.token, baseSeq: 7, upToSeq: 10,
        changes: [
          { table: 'File', key: [sha], op: 'U', row: fileRow(sha) },
          { table: 'Item', key: ['i1'], op: 'U', row: itemRow('i1') },
          { table: 'ItemFile', key: ['i1', 'Video'], op: 'U', row: { ItemId: 'i1', Role: 'Video', Sha256: sha } },
        ],
      });
      assert.deepEqual(p.body, { appliedSeq: 10 });
      assert.equal(await count(deps, 'File'), 1);
      assert.equal(await count(deps, 'Item'), 1);
      const item = await deps.db.first<{ Name: string; CommunityRating: number }>('SELECT Name, CommunityRating FROM "Item" WHERE Id = ?', 'i1');
      assert.equal(item!.Name, '电影 i1');
      assert.equal(item!.CommunityRating, 7.5);
      // Update then delete (D rows carry row:null, as the C# DTO does)
      await call('POST', '/sync/v1/push', {
        token: l.token, baseSeq: 10, upToSeq: 12,
        changes: [
          { table: 'Item', key: ['i1'], op: 'U', row: { ...itemRow('i1'), Name: 'renamed' } },
          { table: 'ItemFile', key: ['i1', 'Video'], op: 'D', row: null },
        ],
      });
      assert.equal((await deps.db.first<{ Name: string }>('SELECT Name FROM "Item" WHERE Id = ?', 'i1'))!.Name, 'renamed');
      assert.equal(await count(deps, 'ItemFile'), 0);
      const a = await call('POST', '/sync/v1/lease', { centerId: 'center-1', token: l.token });
      assert.equal(a.body.appliedSeq, 12);
    });

    test('push: seq gap is 412 with appliedSeq; invalid shapes are 400; nothing applied on failure', async () => {
      const { deps, call, lease } = await setup(kind);
      const l = await lease();
      await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 0, upToSeq: 3, changes: [] });
      const gap = await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 1, upToSeq: 5, changes: [] });
      assert.equal(gap.status, 412);
      assert.deepEqual(gap.body, { appliedSeq: 3 });
      assert.equal((await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 3, upToSeq: 2, changes: [] })).status, 400);
      assert.equal((await call('POST', '/sync/v1/push', { token: l.token, baseSeq: -1, upToSeq: 2, changes: [] })).status, 400);
      assert.equal((await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 3, upToSeq: 4 })).status, 400);
      const many = Array.from({ length: 2001 }, (_, i) => ({ table: 'Library', key: ['l' + i], op: 'D', row: null }));
      assert.equal((await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 3, upToSeq: 4, changes: many })).status, 400);
      const bad = await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 3, upToSeq: 4,
        changes: [{ table: 'Nope', key: ['x'], op: 'U', row: {} }] });
      assert.equal(bad.status, 400);
      assert.ok(typeof bad.body.error === 'string');
      assert.equal((await call('POST', '/sync/v1/lease', { centerId: 'center-1', token: l.token })).body.appliedSeq, 3);
      assert.equal(await count(deps, 'Library'), 0);
    });

    test('push: AppliedSeq is only written by the last batch (injected failure leaves it unchanged and a retry converges)', async (t) => {
      const { deps, call, lease } = await setup(kind);
      if (!deps.fake) return t.skip('needs FakeD1');
      const l = await lease();
      await call('POST', '/sync/v1/snapshot', { token: l.token, part: 0, last: true, upToSeq: 0, tables: {} });
      const changes = Array.from({ length: 5 }, (_, i) => ({ table: 'Library', key: ['l' + i], op: 'U', row: { Id: 'l' + i, Name: 'n' + i, Category: 'Movie', SortOrder: i } }));
      deps.fake.failBatchAt = deps.fake.batchCalls + 1;
      const failed = await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 0, upToSeq: 5, changes });
      assert.equal(failed.status, 500);
      assert.equal((await call('POST', '/sync/v1/lease', { centerId: 'center-1', token: l.token })).body.appliedSeq, 0);
      const retry = await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 0, upToSeq: 5, changes });
      assert.deepEqual(retry.body, { appliedSeq: 5 });
      assert.equal(await count(deps, 'Library'), 5);
    });

    test('snapshot: multi-part, one table per part, replaces the tables atomically on the last part', async () => {
      const { deps, call, lease } = await setup(kind);
      const l = await lease();
      // Stale data that the snapshot must wipe
      await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 0, upToSeq: 2,
        changes: [{ table: 'Library', key: ['old'], op: 'U', row: { Id: 'old', Name: 'x', Category: null, SortOrder: 0 } }] });
      const sha = 'b'.repeat(64);
      const base = { token: l.token, upToSeq: 40 };
      const p0 = await call('POST', '/sync/v1/snapshot', { ...base, part: 0, last: false, tables: { File: [fileRow(sha)] } });
      assert.deepEqual(p0.body, { appliedSeq: 2 });
      assert.equal(await count(deps, 'Library'), 1, 'formal tables are untouched until the last part');
      const p1 = await call('POST', '/sync/v1/snapshot', { ...base, part: 1, last: false, tables: { Item: [itemRow('i1'), itemRow('i2')] } });
      assert.deepEqual(p1.body, { appliedSeq: 2 });
      const p2 = await call('POST', '/sync/v1/snapshot', { ...base, part: 2, last: true, tables: { ItemFile: [{ ItemId: 'i1', Role: 'Video', Sha256: sha }] } });
      assert.deepEqual(p2.body, { appliedSeq: 40 });
      assert.equal(await count(deps, 'Library'), 0);
      assert.equal(await count(deps, 'File'), 1);
      assert.equal(await count(deps, 'Item'), 2);
      assert.equal(await count(deps, 'ItemFile'), 1);
      assert.equal(await count(deps, 'Snap_Item'), 0);
      const next = await deps.db.first('SELECT Value FROM SyncMeta WHERE Key = ?', 'SnapshotNext');
      assert.equal(next, null);
      const after = await call('POST', '/sync/v1/lease', { centerId: 'center-1', token: l.token });
      assert.equal(after.body.appliedSeq, 40);
      assert.equal(after.body.schemaVersion, SYNC_SCHEMA_VERSION);
      // A following push continues from the snapshot's upToSeq
      const push = await call('POST', '/sync/v1/push', { token: l.token, baseSeq: 40, upToSeq: 41, changes: [] });
      assert.deepEqual(push.body, { appliedSeq: 41 });
    });

    test('snapshot: out-of-order part is 400, restarting at part 0 recovers, unknown table is 400', async () => {
      const { deps, call, lease } = await setup(kind);
      const l = await lease();
      const base = { token: l.token, upToSeq: 1 };
      assert.equal((await call('POST', '/sync/v1/snapshot', { ...base, part: 1, last: false, tables: {} })).status, 400);
      await call('POST', '/sync/v1/snapshot', { ...base, part: 0, last: false, tables: { Library: [{ Id: 'a', Name: 'a', Category: null, SortOrder: 0 }] } });
      assert.equal((await call('POST', '/sync/v1/snapshot', { ...base, part: 2, last: false, tables: {} })).status, 400);
      assert.equal((await call('POST', '/sync/v1/snapshot', { ...base, part: 1, last: false, tables: { Bogus: [] } })).status, 400);
      assert.equal((await call('POST', '/sync/v1/snapshot', { ...base, part: 'x', last: false, tables: {} })).status, 400);
      assert.equal((await call('POST', '/sync/v1/snapshot', { ...base, part: 1, last: 'yes', tables: {} })).status, 400);
      // Restart: staging from the abandoned run is discarded
      await call('POST', '/sync/v1/snapshot', { ...base, part: 0, last: true, tables: { Library: [{ Id: 'b', Name: 'b', Category: null, SortOrder: 0 }] } });
      const rows = await deps.db.all<{ Id: string }>('SELECT Id FROM "Library"');
      assert.deepEqual(rows.map(r => r.Id), ['b']);
    });

    test('snapshot: oversized row sets are split into several batches', async (t) => {
      const { deps, call, lease } = await setup(kind);
      if (!deps.fake) return t.skip('needs FakeD1');
      const l = await lease();
      const big = 'x'.repeat(400_000);
      const rows = Array.from({ length: 12 }, (_, i) => ({ Id: 'i' + i, LibraryId: 'l', Name: big, Kind: 'Movie' }));
      const r = await call('POST', '/sync/v1/snapshot', { token: l.token, part: 0, last: true, upToSeq: 3, tables: { Item: rows } });
      assert.equal(r.status, 200);
      assert.equal(await count(deps, 'Item'), 12);
      assert.ok(deps.fake.maxBatchStatements > 0);
    });

    test('remote-changes: JobReport shape, paging, after, ack', async () => {
      const { deps, call, lease } = await setup(kind);
      const l = await lease();
      const empty = await call('GET', `/sync/v1/remote-changes?after=0&token=${encodeURIComponent(l.token)}`);
      assert.deepEqual(empty.body, { changes: [], lastSeq: 0 });
      const manifest = { jobId: 'job-1', sourceSha256: 'c'.repeat(64), durationMs: 1000, video: null, audio: [], subtitles: [], bitrateKey: 'k', files: [] };
      const report = { workerId: 'w1', kind: 'complete', prefix: 'media/job-1-1/', manifest, error: null, log: null, reportedAt: deps.now() };
      for (let i = 1; i <= 502; i++) {
        await deps.db.run("INSERT INTO RemoteChange (TableName, RowKey, Op, Row, CreatedAt) VALUES ('JobReport', ?, 'U', ?, ?)",
          JSON.stringify(['job-' + i, `media/job-${i}-1/`]), JSON.stringify(report), deps.now());
      }
      const page = await call('GET', `/sync/v1/remote-changes?after=0&token=${encodeURIComponent(l.token)}`);
      assert.equal(page.status, 200);
      assert.equal(page.body.changes.length, 500);
      assert.equal(page.body.lastSeq, 500);
      const first = page.body.changes[0];
      assert.deepEqual(Object.keys(first).sort(), ['key', 'op', 'row', 'seq', 'table']);
      assert.equal(first.seq, 1);
      assert.equal(first.table, 'JobReport');
      assert.deepEqual(first.key, ['job-1', 'media/job-1-1/']);
      assert.equal(first.op, 'U');
      assert.equal(first.row.workerId, 'w1');
      assert.equal(first.row.kind, 'complete');
      assert.deepEqual(first.row.manifest, manifest);
      const ack = await call('POST', '/sync/v1/ack', { token: l.token, seq: 500 });
      assert.deepEqual(ack.body, {});
      const rest = await call('GET', `/sync/v1/remote-changes?after=500&token=${encodeURIComponent(l.token)}`);
      assert.deepEqual(rest.body.changes.map((c: any) => c.seq), [501, 502]);
      assert.equal(rest.body.lastSeq, 502);
      assert.equal(await count(deps, 'RemoteChange'), 2);
      // after is case-insensitive as a name and validated
      assert.equal((await call('GET', `/sync/v1/remote-changes?AFTER=501&token=${encodeURIComponent(l.token)}`)).body.changes.length, 1);
      assert.equal((await call('GET', `/sync/v1/remote-changes?after=x&token=${encodeURIComponent(l.token)}`)).status, 400);
      assert.equal((await call('POST', '/sync/v1/ack', { token: l.token, seq: -1 })).status, 400);
      // Empty remote (nothing after) -> lastSeq = after, as SyncService's loop-exit test needs
      const none = await call('GET', `/sync/v1/remote-changes?after=502&token=${encodeURIComponent(l.token)}`);
      assert.deepEqual(none.body, { changes: [], lastSeq: 502 });
    });

    test('config: PUT stores the normalized config in the shape ConfigRequest serializes', async () => {
      const { deps, call, lease } = await setup(kind);
      const l = await lease();
      const r = await call('PUT', '/sync/v1/config', {
        token: l.token,
        storages: [
          { id: 'abc-1', kind: 'R2', bucket: 'media', endpoint: 'acc.r2.cloudflarestorage.com', region: 'auto', useHttp: false, forcePathStyle: true,
            accessMode: 'Worker', delivery: 'Hmac', hmacTtlSeconds: 21600, cacheControl: null, isDefaultStreaming: true },
          { id: 's3-1', kind: 'S3', bucket: 'b2', endpoint: null, region: null, useHttp: false, forcePathStyle: false,
            accessMode: 'Backend', delivery: 'Proxy', hmacTtlSeconds: null, cacheControl: 'public', isDefaultStreaming: false },
        ],
        workers: [{ id: 'w1', name: 'Worker 1', tokenHash: 'ABCDEF' }],
      });
      assert.deepEqual(r.body, {});
      const config = await getConfig(deps.db, deps.now());
      assert.equal(config.storages.length, 2);
      assert.equal(config.storages[0]!.host, 'acc.r2.cloudflarestorage.com');
      assert.equal(config.storages[1]!.host, 's3.us-east-1.amazonaws.com');
      assert.equal(config.workers[0]!.tokenHash, 'abcdef');
      assert.equal((await call('PUT', '/sync/v1/config', { token: l.token, storages: 1, workers: [] })).status, 400);
    });
  });
}
