import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureSchema } from '../src/db/schema.ts';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { registerReportRoutes } from '../src/report/routes.ts';
import { parseConfig, saveConfig } from '../src/sync/config.ts';
import { sha256Hex } from '../src/util/crypto.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import type { DbKind } from './support/deps.ts';

const TOKEN = 'worker-secret-token';
const PREFIX = 'media/job-1-2/';
const manifest = { jobId: 'job-1', sourceSha256: 'ab'.repeat(32), durationMs: 1000, video: null, audio: [], subtitles: [], bitrateKey: 'k', files: [] };

async function setup(kind: DbKind) {
  const deps = makeDeps({ kind });
  await ensureSchema(deps.db);
  await saveConfig(deps.db, parseConfig({
    storages: [],
    workers: [{ id: 'w1', name: 'Worker', tokenHash: (await sha256Hex(TOKEN)).toUpperCase() }],
  }, deps.now()));
  const router = new Router<Handler>();
  registerReportRoutes(router);
  const post = async (path: string, body: unknown, token: string | null = TOKEN) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const res = await dispatch(router, deps, new Request('http://test.local' + path, {
      method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
    }));
    assert.ok(res);
    return res;
  };
  return { deps, post };
}

for (const kind of DB_KINDS) {
  test(`[${kind}] complete stores a JobReport readable by MediaCenter`, async () => {
    const { deps, post } = await setup(kind);
    const res = await post('/report/v1/jobs/job-1/complete', { prefix: PREFIX, manifest });
    assert.equal(res.status, 200);
    const { seq } = await res.json() as { seq: number };
    assert.ok(seq > 0);
    const row = await deps.db.first<{ Seq: number; TableName: string; RowKey: string; Op: string; Row: string; CreatedAt: number }>(
      'SELECT * FROM RemoteChange');
    assert.equal(row!.Seq, seq);
    assert.equal(row!.TableName, 'JobReport');
    assert.equal(row!.Op, 'U');
    assert.deepEqual(JSON.parse(row!.RowKey), ['job-1', PREFIX]);
    assert.deepEqual(JSON.parse(row!.Row), {
      workerId: 'w1', kind: 'complete', prefix: PREFIX, manifest, error: null, log: null, reportedAt: deps.now(),
    });
  });

  test(`[${kind}] fail stores error and log, truncating`, async () => {
    const { deps, post } = await setup(kind);
    const res = await post('/report/v1/jobs/job-1/fail', { prefix: PREFIX, error: 'e'.repeat(3000), log: 'l'.repeat(70000) });
    assert.equal(res.status, 200);
    const row = JSON.parse((await deps.db.first<{ Row: string }>('SELECT Row FROM RemoteChange'))!.Row);
    assert.equal(row.kind, 'fail');
    assert.equal(row.manifest, null);
    assert.equal(row.error.length, 2000);
    assert.equal(row.log.length, 64000);

    const noLog = await post('/report/v1/jobs/job-2/fail', { prefix: 'media/job-2-1/', error: 'boom', log: null });
    assert.equal(noLog.status, 200);
  });

  test(`[${kind}] duplicate report keeps the first and returns the same seq`, async () => {
    const { deps, post } = await setup(kind);
    const a = await (await post('/report/v1/jobs/job-1/fail', { prefix: PREFIX, error: 'first' })).json() as { seq: number };
    const b = await (await post('/report/v1/jobs/job-1/fail', { prefix: PREFIX, error: 'second' })).json() as { seq: number };
    assert.equal(a.seq, b.seq);
    const rows = await deps.db.all<{ Row: string }>('SELECT Row FROM RemoteChange');
    assert.equal(rows.length, 1);
    assert.equal(JSON.parse(rows[0]!.Row).error, 'first');
  });

  test(`[${kind}] unknown, missing or wrong tokens are 401`, async () => {
    const { deps, post } = await setup(kind);
    const body = { prefix: PREFIX, error: 'x' };
    assert.equal((await post('/report/v1/jobs/job-1/fail', body, 'nope')).status, 401);
    assert.equal((await post('/report/v1/jobs/job-1/fail', body, null)).status, 401);
    assert.equal((await post('/report/v1/jobs/job-1/complete', { prefix: PREFIX, manifest }, 'nope')).status, 401);
    assert.equal((await deps.db.all('SELECT * FROM RemoteChange')).length, 0);
  });

  test(`[${kind}] malformed requests are 400`, async () => {
    const { post } = await setup(kind);
    const complete = '/report/v1/jobs/job-1/complete';
    const fail = '/report/v1/jobs/job-1/fail';
    assert.equal((await post(complete, 'not json')).status, 400);
    assert.equal((await post(complete, { prefix: 'media/other-1/', manifest })).status, 400);
    assert.equal((await post(complete, { prefix: 'media/job-1-2', manifest })).status, 400);
    assert.equal((await post(complete, { manifest })).status, 400);
    assert.equal((await post(complete, { prefix: PREFIX })).status, 400);
    assert.equal((await post(complete, { prefix: PREFIX, manifest: { jobId: 'job-1' } })).status, 400);
    assert.equal((await post(fail, { prefix: PREFIX })).status, 400);
    assert.equal((await post(fail, { prefix: PREFIX, error: '  ' })).status, 400);
    assert.equal((await post(fail, { prefix: PREFIX, error: 'x', log: 5 })).status, 400);
    assert.equal((await post(fail, [1])).status, 400);
  });

  test(`[${kind}] jobId is decoded and case is preserved`, async () => {
    const { deps, post } = await setup(kind);
    const res = await post('/REPORT/v1/jobs/Job%2F%20X/Fail', { prefix: 'media/Job/ X-1/', error: 'x' });
    // The decoded id contains '/', so the prefix is not a plain segment but still matches the rule.
    assert.equal(res.status, 200);
    const row = await deps.db.first<{ RowKey: string }>('SELECT RowKey FROM RemoteChange');
    assert.deepEqual(JSON.parse(row!.RowKey), ['Job/ X', 'media/Job/ X-1/']);
  });
}
