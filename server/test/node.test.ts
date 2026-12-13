import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { DirWebAssets } from '../src/node/dirAssets.ts';
import { discardUnreadBody, toRequest, writeResponse } from '../src/node/http.ts';
import worker from '../src/worker.ts';
import type { Env } from '../src/worker.ts';
import { FakeD1 } from './support/fakeD1.ts';

async function listen(handler: (req: Request) => Promise<Response>, publicUrl: string | null): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    void handler(toRequest(req, publicUrl)).then(r => writeResponse(res, r));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe('node http bridge', () => {
  test('POST body, headers and public url reach the Request', async () => {
    const { server, url } = await listen(async req => {
      const body = await req.json();
      return Response.json({ body, origin: new URL(req.url).origin, h: req.headers.get('x-test'), path: new URL(req.url).pathname + new URL(req.url).search });
    }, 'https://pub.example/');
    try {
      const res = await fetch(`${url}/a/b?x=1`, { method: 'POST', body: JSON.stringify({ k: 1 }), headers: { 'x-test': 'v', 'content-type': 'application/json' } });
      assert.deepEqual(await res.json(), { body: { k: 1 }, origin: 'https://pub.example', h: 'v', path: '/a/b?x=1' });
    } finally { server.close(); }
  });

  test('host header is the base without public url; streaming body is written fully', async () => {
    const { server, url } = await listen(async req => {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          const enc = new TextEncoder();
          c.enqueue(enc.encode(new URL(req.url).origin + '|'));
          for (let i = 0; i < 100; i++) c.enqueue(enc.encode('chunk'));
          c.close();
        },
      });
      return new Response(stream, { status: 201, headers: { 'x-a': 'b' } });
    }, null);
    try {
      const res = await fetch(`${url}/`);
      assert.equal(res.status, 201);
      assert.equal(res.headers.get('x-a'), 'b');
      assert.equal(await res.text(), `${url}|` + 'chunk'.repeat(100));
    } finally { server.close(); }
  });
  test('a body the handler left unread is drained before the response', async () => {
    // Otherwise a "Connection: close" request (nginx's default upstream) is closed with unread data and the
    // client can get a reset instead of the response.
    const server = createServer((req, res) => {
      const request = toRequest(req, null);
      void (async () => {
        await discardUnreadBody(request);
        await writeResponse(res, new Response(null, { status: 204, headers: { 'x-complete': String(req.complete) } }));
      })();
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    try {
      const res = await fetch(`http://127.0.0.1:${address.port}/x`, { method: 'POST', body: 'x'.repeat(256 * 1024) });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get('x-complete'), 'true');
    } finally { server.close(); }
  });
});

describe('DirWebAssets', () => {
  test('reads files and rejects traversal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dousha-dir-'));
    try {
      const dir = join(root, 'web');
      mkdirSync(join(dir, 'assets'), { recursive: true });
      writeFileSync(join(dir, 'index.html'), '<html></html>');
      writeFileSync(join(dir, 'assets', 'a.js'), 'x');
      writeFileSync(join(root, 'secret.txt'), 'nope');
      const assets = new DirWebAssets(dir);
      const index = await assets.get('index.html');
      assert.equal(index?.contentType, 'text/html; charset=utf-8');
      assert.equal(new TextDecoder().decode(index!.body), '<html></html>');
      assert.equal((await assets.get('assets/a.js'))?.contentType, 'text/javascript; charset=utf-8');
      assert.equal(await assets.get('missing.html'), null);
      assert.equal(await assets.get('../secret.txt'), null);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('worker entry', () => {
  const kv: KVNamespace = {
    get: (async () => null) as KVNamespace['get'],
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} } as ExecutionContext;

  test('serves the app and caches it per env object', async () => {
    const env: Env = { DB: new FakeD1(), WEB: kv, ADMIN_SECRET: 'x', SERVER_NAME: 'S' };
    const info = await worker.fetch(new Request('http://w.test/System/Info/Public'), env, ctx);
    assert.equal(info.status, 200);
    assert.equal(((await info.json()) as { ServerName: string }).ServerName, 'S');
    const lease = await worker.fetch(new Request('http://w.test/sync/v1/lease', { method: 'POST', body: JSON.stringify({ centerId: 'c1', token: null }), headers: { Authorization: 'Bearer x', 'Content-Type': 'application/json' } }), env, ctx);
    assert.equal(lease.status, 200);
    const denied = await worker.fetch(new Request('http://w.test/sync/v1/lease', { method: 'POST' }), env, ctx);
    assert.ok(denied.status === 401 || denied.status === 403);
  });
});
