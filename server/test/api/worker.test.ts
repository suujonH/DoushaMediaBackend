import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../../src/worker.ts';
import type { Env } from '../../src/worker.ts';
import { FakeD1 } from '../support/fakeD1.ts';

class FakeKv implements KVNamespace {
  readonly store = new Map<string, string>();
  get(key: string, type: 'text'): Promise<string | null>;
  get(key: string, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
  async get(key: string, type: 'text' | 'arrayBuffer'): Promise<string | ArrayBuffer | null> {
    const value = this.store.get(key);
    if (value === undefined) return null;
    const bytes = new TextEncoder().encode(value);
    return type === 'text' ? value : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as ExecutionContext;

test('worker entry: lease, snapshot, web from KV, generated config.json', async () => {
  const kv = new FakeKv();
  kv.store.set('web/current', 'v1');
  kv.store.set('web/v1/index.html', '<html>app</html>');
  kv.store.set('web/v1/assets/app.js', 'console.log(1)');
  const env: Env = { DB: new FakeD1(), WEB: kv, ADMIN_SECRET: 'sec', SERVER_NAME: 'S' };
  const call = (method: string, path: string, json?: unknown, auth = false) => {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = 'Bearer sec';
    const init: RequestInit = { method, headers, redirect: 'manual' };
    if (json !== undefined) {
      init.body = JSON.stringify(json);
      headers['content-type'] = 'application/json';
    }
    return worker.fetch(new Request('https://w.test' + path, init), env, ctx);
  };

  // health check as run by the deployer: mixed case, no auth, brand-new database
  const info = await call('GET', '/System/Info/Public');
  assert.equal(info.status, 200);
  assert.equal(((await info.json()) as { ServerName: string }).ServerName, 'S');

  const lease = await (await call('POST', '/sync/v1/lease', { centerId: 'c1', token: null }, true)).json() as { token: string };
  const snapshot = await call('POST', '/sync/v1/snapshot', {
    token: lease.token, part: 0, last: true, upToSeq: 2,
    tables: { Library: [{ Id: 'l1', Name: '电影', Category: 'Video', SortOrder: 0 }] },
  }, true);
  assert.equal(snapshot.status, 200);
  assert.deepEqual(await snapshot.json(), { appliedSeq: 2 });

  const root = await call('GET', '/');
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), '/web/');
  const index = await call('GET', '/web/');
  assert.equal(index.status, 200);
  assert.equal(await index.text(), '<html>app</html>');
  const js = await call('GET', '/web/assets/app.js');
  assert.equal(await js.text(), 'console.log(1)');
  const config = await (await call('GET', '/web/config.json')).json() as Record<string, unknown>;
  assert.deepEqual(config.defaultServerURLs, ['https://w.test']);
  assert.equal(config.allowServerSelection, false);
});
