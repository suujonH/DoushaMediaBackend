import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DB_KINDS } from '../support/deps.ts';
import { createHarness } from '../support/harness.ts';

const ADMIN = 'test-admin';
const JOB = '0193a1b2-0000-7000-8000-000000000001';
// sha256("worker-token")
const WORKER_HASH = 'dedd02022dba76562722a9463558e4124c82c5e6a09e925e6b11eec9a7042bf7';

// The JSON literals below are what the real MediaCenter (SyncClient) and Worker (ReportClient) send.
for (const kind of DB_KINDS) {
  describe(`sync + report contract (${kind})`, () => {
    test('lease, snapshot, push, config, reports, remote changes and lease conflict', async () => {
      const h = createHarness({ kind });
      const admin = (method: string, path: string, json?: unknown) => h.request(method, path, { json, token: ADMIN });

      const leaseRes = await admin('POST', '/sync/v1/lease', { centerId: 'c1', token: null });
      assert.equal(leaseRes.status, 200);
      const lease = await leaseRes.json() as Record<string, unknown>;
      assert.deepEqual(Object.keys(lease).sort(), ['appliedSeq', 'expiresAt', 'schemaVersion', 'token']);
      assert.equal(typeof lease.token, 'string');
      assert.equal(typeof lease.expiresAt, 'number');
      assert.equal(lease.appliedSeq, 0);
      assert.equal(lease.schemaVersion, 0);
      const T = lease.token as string;

      const snapshot = await admin('POST', '/sync/v1/snapshot', {
        token: T, part: 0, last: true, upToSeq: 5,
        tables: { Library: [{ Id: 'lib-1', Name: '电影', Category: 'Movie', SortOrder: 0 }] },
      });
      assert.equal(snapshot.status, 200);
      assert.deepEqual(await snapshot.json(), { appliedSeq: 5 });

      const push = await admin('POST', '/sync/v1/push', {
        token: T, baseSeq: 5, upToSeq: 7,
        changes: [
          { table: 'Library', key: ['lib-1'], op: 'U', row: { Id: 'lib-1', Name: '电影2', Category: 'Movie', SortOrder: 1 } },
          { table: 'AudioInfo', key: ['sha1', 0], op: 'D', row: null },
        ],
      });
      assert.equal(push.status, 200);
      assert.deepEqual(await push.json(), { appliedSeq: 7 });
      const stale = await admin('POST', '/sync/v1/push', { token: T, baseSeq: 5, upToSeq: 8, changes: [] });
      assert.equal(stale.status, 412);
      assert.deepEqual(await stale.json(), { appliedSeq: 7 });
      // an empty push still advances the sequence
      const empty = await admin('POST', '/sync/v1/push', { token: T, baseSeq: 7, upToSeq: 9, changes: [] });
      assert.deepEqual(await empty.json(), { appliedSeq: 9 });
      const library = await h.deps.db.first<{ Name: string }>('SELECT Name FROM "Library" WHERE Id = ?', 'lib-1');
      assert.equal(library?.Name, '电影2');

      const config = await admin('PUT', '/sync/v1/config', {
        token: T,
        storages: [
          { id: 's3-1', kind: 'S3', bucket: 'b', endpoint: '127.0.0.1:9000', region: 'us-east-1', useHttp: true, forcePathStyle: true,
            accessMode: 'Worker', delivery: 'Hmac', hmacTtlSeconds: 21600, cacheControl: null, isDefaultStreaming: true },
          { id: 'aws-1', kind: 'S3', bucket: 'b2', endpoint: null, region: null, useHttp: false, forcePathStyle: false,
            accessMode: 'Backend', delivery: 'Proxy', hmacTtlSeconds: null, cacheControl: null, isDefaultStreaming: false },
        ],
        workers: [{ id: 'w-1', name: 'worker', tokenHash: WORKER_HASH }],
      });
      assert.equal(config.status, 200);
      assert.deepEqual(await config.json(), {});

      const manifest = { jobId: JOB, sourceSha256: 'ab12', durationMs: 1000, video: [], audio: [], subtitles: [], bitrateKey: null, files: [] };
      const worker = (path: string, json: unknown, token = 'worker-token') => h.request('POST', `/report/v1/jobs/${path}`, { json, token });
      const complete = await worker(`${JOB}/complete`, { prefix: `media/${JOB}-1/`, manifest });
      assert.equal(complete.status, 200);
      const completeSeq = ((await complete.json()) as { seq: number }).seq;
      assert.equal(typeof completeSeq, 'number');
      const fail = await worker(`${JOB}/fail`, { prefix: `media/${JOB}-2/`, error: 'ffmpeg exited', log: null });
      assert.equal(fail.status, 200);
      const duplicate = await worker(`${JOB}/complete`, { prefix: `media/${JOB}-1/`, manifest });
      assert.equal(((await duplicate.json()) as { seq: number }).seq, completeSeq);
      assert.equal((await worker(`${JOB}/complete`, { prefix: 'x', manifest }, 'wrong')).status, 401);
      // the job id is percent-encoded by Uri.EscapeDataString
      const encoded = await worker('job%20with%20space/fail', { prefix: 'media/job with space-1/', error: 'e', log: 'l' });
      assert.equal(encoded.status, 200);

      const changesRes = await admin('GET', `/sync/v1/remote-changes?after=0&token=${T}`);
      assert.equal(changesRes.status, 200);
      const changes = await changesRes.json() as { changes: any[]; lastSeq: number };
      assert.equal(changes.changes.length, 3);
      const first = changes.changes[0];
      assert.equal(first.table, 'JobReport');
      assert.deepEqual(first.key, [JOB, `media/${JOB}-1/`]);
      assert.equal(first.op, 'U');
      assert.equal(first.row.workerId, 'w-1');
      assert.equal(first.row.kind, 'complete');
      assert.equal(typeof first.row.manifest, 'object');
      assert.equal(first.row.manifest.sourceSha256, 'ab12');
      assert.equal(changes.changes[1].row.kind, 'fail');
      assert.equal(changes.changes[1].row.error, 'ffmpeg exited');
      assert.equal(changes.changes[2].key[0], 'job with space');
      assert.equal(changes.lastSeq, changes.changes[2].seq);

      const ack = await admin('POST', '/sync/v1/ack', { token: T, seq: changes.lastSeq });
      assert.equal(ack.status, 200);
      assert.deepEqual(await ack.json(), {});
      const after = await (await admin('GET', `/sync/v1/remote-changes?after=${changes.lastSeq}&token=${T}`)).json() as any;
      assert.deepEqual(after.changes, []);
      assert.equal(after.lastSeq, changes.lastSeq);

      const conflict = await admin('POST', '/sync/v1/lease', { centerId: 'c2', token: null });
      assert.equal(conflict.status, 409);
      const body = await conflict.json() as { holder: string; expiresAt: number };
      assert.equal(body.holder, 'c1');
      assert.equal(typeof body.expiresAt, 'number');

      // the same centerId may take the lease again (MediaCenter restart); the schema is now 14
      const again = await (await admin('POST', '/sync/v1/lease', { centerId: 'c1', token: null })).json() as any;
      assert.equal(again.schemaVersion, 14);
      assert.equal(again.appliedSeq, 9);
    });

    test('errors: wrong admin secret 401, bad bodies 400, error body shape', async () => {
      const h = createHarness({ kind });
      const denied = await h.request('POST', '/sync/v1/lease', { json: { centerId: 'c1', token: null }, token: 'nope' });
      assert.equal(denied.status, 401);
      assert.equal(typeof ((await denied.json()) as { error: string }).error, 'string');
      assert.equal((await h.request('POST', '/sync/v1/lease', { json: { centerId: 'c1', token: null } })).status, 401);
      const { token } = await (await h.request('POST', '/sync/v1/lease', { json: { centerId: 'c1', token: null }, token: ADMIN })).json() as { token: string };
      const tooMany = await h.request('POST', '/sync/v1/push', { token: ADMIN, json: { token, baseSeq: 0, upToSeq: 1, changes: Array.from({ length: 2001 }, () => ({ table: 'Library', key: ['x'], op: 'D', row: null })) } });
      assert.equal(tooMany.status, 400);
      const backwards = await h.request('POST', '/sync/v1/push', { token: ADMIN, json: { token, baseSeq: 5, upToSeq: 3, changes: [] } });
      assert.equal(backwards.status, 400);
      const gap = await h.request('POST', '/sync/v1/snapshot', { token: ADMIN, json: { token, part: 3, last: true, upToSeq: 1, tables: {} } });
      assert.equal(gap.status, 400);
    });

    test('multi-part snapshot (one table per part) replaces the previous content', async () => {
      const h = createHarness({ kind });
      const admin = (method: string, path: string, json?: unknown) => h.request(method, path, { json, token: ADMIN });
      const { token } = await (await admin('POST', '/sync/v1/lease', { centerId: 'c1', token: null })).json() as { token: string };
      const part = (n: number, last: boolean, tables: unknown) => admin('POST', '/sync/v1/snapshot', { token, part: n, last, upToSeq: 3, tables });
      assert.equal((await part(0, false, { Library: [{ Id: 'a', Name: 'A', Category: 'Video', SortOrder: 0 }] })).status, 200);
      assert.equal((await part(1, true, { File: [{ Sha256: 's1', Uid: 'u', Size: 1, LastModified: 2, Mime: 'video/mp4', OutputId: null }] })).status, 200);
      assert.equal((await h.deps.db.first<{ c: number }>('SELECT count(*) c FROM "Library"'))?.c, 1);
      // an empty snapshot clears everything
      assert.equal((await part(0, true, {})).status, 200);
      assert.equal((await h.deps.db.first<{ c: number }>('SELECT count(*) c FROM "Library"'))?.c, 0);
      assert.equal((await h.deps.db.first<{ c: number }>('SELECT count(*) c FROM "File"'))?.c, 0);
    });
  });
}
