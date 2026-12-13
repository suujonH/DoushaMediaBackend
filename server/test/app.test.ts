import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createApp, registerAllRoutes } from '../src/app.ts';
import { ensureSchema } from '../src/db/schema.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { Ids } from '../src/jellyfin/ids.ts';
import { StateStore } from '../src/jellyfin/state.ts';
import { saveConfig } from '../src/sync/config.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import type { DbKind } from './support/deps.ts';
import { FakeS3 } from './support/fakeS3.ts';
import { TEST_CONFIG, TEST_STORAGE, TEST_WORKER_TOKEN, T0 } from './support/fixtures.ts';

const ADMIN = 'Bearer test-admin';

class RecordingRouter extends Router<Handler> {
  readonly added: { methods: string[]; pattern: string; handler: Handler }[] = [];
  override add(methods: string | readonly string[], pattern: string, handler: Handler): void {
    this.added.push({ methods: (typeof methods === 'string' ? [methods] : [...methods]).map(m => m.toUpperCase()), pattern, handler });
    super.add(methods, pattern, handler);
  }
}

describe('app routes', () => {
  test('registers every module without conflicts', () => {
    const router = new RecordingRouter();
    registerAllRoutes(router);
    assert.ok(router.added.length > 40);

    // Same method + template (placeholder names and case ignored) registered twice.
    const seen = new Map<string, string>();
    for (const r of router.added) {
      const shape = r.pattern.toLowerCase().replace(/\{[^}]*\}/g, m => (m.startsWith('{*') ? '{*}' : '{}'));
      for (const m of r.methods) {
        const key = `${m} ${shape}`;
        assert.ok(!seen.has(key), `duplicate route ${key}: ${seen.get(key)} and ${r.pattern}`);
        seen.set(key, r.pattern);
      }
    }

    // A literal route must win over any catch-all/placeholder route that also matches its path.
    for (const r of router.added) {
      if (/[{}]/.test(r.pattern)) continue;
      for (const m of r.methods) {
        assert.equal(router.match(m, r.pattern)?.handler, r.handler, `${m} ${r.pattern} is shadowed`);
        assert.equal(router.match(m, r.pattern.toUpperCase())?.handler, r.handler, `${m} ${r.pattern} (upper) is shadowed`);
      }
    }
  });
});

for (const kind of DB_KINDS) {
  async function setup(k: DbKind) {
    const deps = makeDeps({ kind: k });
    const app = createApp(deps);
    const s3 = new FakeS3();
    deps.setFetch(r => s3.handle(r));
    const call = (method: string, path: string, init: { json?: unknown; headers?: Record<string, string> } = {}): Promise<Response> => {
      const headers: Record<string, string> = { ...init.headers };
      let body: string | undefined;
      if (init.json !== undefined) {
        body = JSON.stringify(init.json);
        headers['content-type'] = 'application/json';
      }
      return app.fetch(new Request('http://test.local' + path, { method, headers, body }));
    };
    return { deps, app, call };
  }

  describe(`app (${kind})`, () => {
    test('unknown path is 404 JSON', async () => {
      const { call } = await setup(kind);
      const res = await call('GET', '/nope/nothing');
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { error: 'Not found' });
    });

    test('CORS: preflight and normal responses', async () => {
      const { call } = await setup(kind);
      const pre = await call('OPTIONS', '/Items', { headers: { origin: 'http://x.test', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-a' } });
      assert.equal(pre.status, 204);
      assert.equal(pre.headers.get('access-control-allow-origin'), '*');
      assert.equal(pre.headers.get('access-control-allow-methods'), 'POST');
      assert.equal(pre.headers.get('access-control-allow-headers'), 'x-a');
      const res = await call('GET', '/SYSTEM/INFO/PUBLIC', { headers: { origin: 'http://x.test' } });
      assert.equal(res.status, 200); // fresh database: the schema is created on demand
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      assert.equal((await call('GET', '/SYSTEM/INFO/PUBLIC')).headers.get('access-control-allow-origin'), null);
      assert.equal((await call('GET', '/nope', { headers: { origin: 'http://x.test' } })).headers.get('access-control-allow-origin'), '*');
    });

    test('/web/ConfigurationPages goes to the system route, not the web catch-all', async () => {
      const { call } = await setup(kind);
      assert.equal((await call('GET', '/web/ConfigurationPages')).status, 401);
      assert.equal((await call('GET', '/web/configurationpages')).status, 401);
    });

    test('unknown errors answer 500 without details; HttpError keeps its status', async () => {
      const { deps, call } = await setup(kind);
      const orig = console.error;
      console.error = () => {};
      try {
        const pub = await call('GET', '/System/Info/Public');
        assert.equal(pub.status, 200);
        const real = deps.db.first.bind(deps.db);
        deps.db.first = (async () => { throw new Error('secret-detail'); }) as typeof deps.db.first;
        const res = await call('GET', '/System/Info/Public');
        deps.db.first = real;
        assert.equal(res.status, 500);
        assert.deepEqual(await res.json(), { error: 'Internal Server Error' });
        assert.equal((await call('POST', '/sync/v1/lease', { json: { centerId: 'c', token: null } })).status, 401);
      } finally {
        console.error = orig;
      }
    });

    test('smoke: lease, push, catalog via dousha and Jellyfin, report, remote-changes', async () => {
      const { deps, call } = await setup(kind);
      await ensureSchema(deps.db);
      await saveConfig(deps.db, { ...TEST_CONFIG, storages: [TEST_STORAGE] });
      const admin = { authorization: ADMIN };

      const lease = await call('POST', '/sync/v1/lease', { json: { centerId: 'c1', token: null }, headers: admin });
      assert.equal(lease.status, 200);
      const { token } = await lease.json() as { token: string };

      const libId = '11111111-0000-4000-8000-000000000001';
      const itemId = '11111111-0000-4000-8000-000000000002';
      const sha = 'ab'.repeat(32);
      const manifest = JSON.stringify({
        jobId: 'job', sourceSha256: sha, durationMs: 60_000, audio: [], subtitles: [], bitrateKey: null, files: [],
        video: [{ id: '720', codec: 'h264', width: 1280, height: 720, frameRate: 24, bitRate: 2_000_000, peakBitRate: 2_100_000, key: 'v/720.mp4', playlistKey: 'v/720.m3u8' }],
      });
      const push = await call('POST', '/sync/v1/push', {
        headers: admin,
        json: {
          token, baseSeq: 0, upToSeq: 5,
          changes: [
            { table: 'Library', key: [libId], op: 'U', row: { Id: libId, Name: '电影', Category: 'Video', SortOrder: 1 } },
            { table: 'Item', key: [itemId], op: 'U', row: {
              Id: itemId, LibraryId: libId, ParentId: null, Kind: 'Video', Name: 'Smoke Movie', SortName: null, SortOrder: 0, Overview: null, Year: 2021,
              PremiereDate: null, OfficialRating: null, CommunityRating: null, Genres: null, Studios: null, People: null, ProviderIds: null,
              DateCreated: T0, DateModified: T0, Number: null, StreamingStorageId: null } },
            { table: 'File', key: [sha], op: 'U', row: { Sha256: sha, Uid: 'u1', Size: 10, LastModified: T0, Mime: 'video/mp4', OutputId: 'o1' } },
            { table: 'ItemFile', key: [itemId, 'Source'], op: 'U', row: { ItemId: itemId, Role: 'Source', Sha256: sha } },
            { table: 'TranscodeOutput', key: ['o1'], op: 'U', row: {
              Id: 'o1', Sha256: sha, JobId: 'job', StorageId: TEST_STORAGE.id, Prefix: 'media/job-o1-1/', Manifest: manifest, CompletedAt: T0, Retired: 0 } },
          ],
        },
      });
      assert.equal(push.status, 200, await push.clone().text());
      assert.deepEqual(await push.json(), { appliedSeq: 5 });

      // Jellyfin login, then read the pushed catalog through both APIs.
      const state = new StateStore(deps.db, deps.now);
      await state.createUser('bob', 'pw', false);
      const login = await call('POST', '/Users/AuthenticateByName', { json: { Username: 'bob', Pw: 'pw' } });
      assert.equal(login.status, 200);
      const auth = await login.json() as { AccessToken: string; User: { Id: string } };
      const jf = { 'x-emby-token': auth.AccessToken };

      const libs = await (await call('GET', '/dousha/v1/libraries', { headers: jf })).json() as { id: string; name: string; childCount: number }[];
      const lib = libs.find(l => l.name === '电影');
      assert.ok(lib, 'pushed library is visible');
      assert.equal(lib.id, Ids.n(libId));
      assert.equal(lib.childCount, 1);

      const items = await call('GET', `/Items?ParentId=${Ids.n(libId)}&Recursive=true&UserId=${auth.User.Id}`, { headers: jf });
      assert.equal(items.status, 200);
      const body = await items.json() as { Items: { Id: string; Name: string }[]; TotalRecordCount: number };
      assert.equal(body.TotalRecordCount, 1);
      assert.deepEqual(body.Items.map(i => [i.Id, i.Name]), [[Ids.n(itemId), 'Smoke Movie']]);

      // Worker report shows up as a remote change for the center.
      const prefix = 'media/job-o1-1/';
      const report = await call('POST', '/report/v1/jobs/job/complete', {
        headers: { authorization: `Bearer ${TEST_WORKER_TOKEN}` },
        json: { prefix, manifest: { jobId: 'job', sourceSha256: sha, durationMs: 60_000, video: null, audio: [], subtitles: [], bitrateKey: 'k', files: [] } },
      });
      assert.equal(report.status, 200, await report.clone().text());
      const changes = await call('GET', `/sync/v1/remote-changes?after=0&token=${encodeURIComponent(token)}`, { headers: admin });
      assert.equal(changes.status, 200);
      const page = await changes.json() as { changes: { seq: number; table: string; key: string[]; row: { kind: string } }[]; lastSeq: number };
      assert.equal(page.changes.length, 1);
      assert.equal(page.changes[0]!.table, 'JobReport');
      assert.deepEqual(page.changes[0]!.key, ['job', prefix]);
      assert.equal(page.changes[0]!.row.kind, 'complete');
      assert.equal(page.lastSeq, page.changes[0]!.seq);
    });
  });
}
