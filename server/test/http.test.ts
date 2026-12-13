import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Query, readJson, bearerToken } from '../src/http/request.ts';
import { json, jellyfinJson, errorJson, redirect, empty, withCors, preflight } from '../src/http/response.ts';
import { dispatch, errorResponse } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { BadRequest, HttpError } from '../src/http/errors.ts';
import type { AppDeps } from '../src/env.ts';

const deps = {} as AppDeps;

test('Query is case-insensitive', () => {
  const q = new Query(new URLSearchParams('UserId=1&userid=2&x='));
  assert.equal(q.get('userId'), '1');
  assert.deepEqual(q.getAll('USERID'), ['1', '2']);
  assert.equal(q.has('X'), true);
  assert.equal(q.get('x'), '');
  assert.equal(q.get('nope'), null);
  assert.deepEqual(q.getAll('nope'), []);
});

test('readJson', async () => {
  const req = (body: string) => new Request('http://x/', { method: 'POST', body });
  assert.deepEqual(await readJson(req('{"a":1}')), { a: 1 });
  await assert.rejects(readJson(req('')), (e: unknown) => e instanceof BadRequest && e.message === '请求体不是有效的 JSON');
  await assert.rejects(readJson(req('{')), BadRequest);
});

test('bearerToken', () => {
  const h = (v?: string) => new Request('http://x/', v === undefined ? {} : { headers: { authorization: v } });
  assert.equal(bearerToken(h('Bearer abc')), 'abc');
  assert.equal(bearerToken(h('bearer   abc  ')), 'abc');
  assert.equal(bearerToken(h('Bearer ')), null);
  assert.equal(bearerToken(h('Basic abc')), null);
  assert.equal(bearerToken(h()), null);
});

test('response helpers', async () => {
  const j = json({ a: null }, 201, { 'x-a': '1' });
  assert.equal(j.status, 201);
  assert.equal(j.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(j.headers.get('x-a'), '1');
  assert.equal(await j.text(), '{"a":null}');
  assert.equal(await jellyfinJson({ a: null, b: [null], c: 1 }).text(), '{"b":[null],"c":1}');
  const e = errorJson(404, '没有');
  assert.equal(e.status, 404);
  assert.deepEqual(await e.json(), { error: '没有' });
  const r = redirect('/web/');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/web/');
  assert.equal(empty().status, 204);
});

test('CORS', () => {
  const plain = new Request('http://x/');
  const res = json({});
  assert.equal(withCors(res, plain), res);
  const cross = new Request('http://x/', { headers: { origin: 'http://o' } });
  // immutable headers (as from fetch) must still work
  const immutable = Response.redirect('http://y/', 302);
  assert.equal(withCors(immutable, cross).headers.get('access-control-allow-origin'), '*');
  assert.equal(withCors(json({}), cross).headers.get('access-control-allow-origin'), '*');
  const p = preflight(new Request('http://x/', { method: 'OPTIONS', headers: { 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-a' } }));
  assert.equal(p.status, 204);
  assert.equal(p.headers.get('access-control-allow-methods'), 'PUT');
  assert.equal(p.headers.get('access-control-allow-headers'), 'x-a');
  const d = preflight(new Request('http://x/', { method: 'OPTIONS' }));
  assert.equal(d.headers.get('access-control-allow-headers'), '*');
  assert.equal(d.headers.get('access-control-max-age'), '86400');
});

test('errorResponse', async () => {
  const a = errorResponse(new HttpError(409, 'busy', { holder: 'c' }));
  assert.equal(a.status, 409);
  assert.deepEqual(await a.json(), { holder: 'c' });
  const b = errorResponse(new BadRequest('坏'));
  assert.deepEqual(await b.json(), { error: '坏' });
  const orig = console.error;
  console.error = () => {};
  try {
    const c = errorResponse(new Error('boom'));
    assert.equal(c.status, 500);
    assert.deepEqual(await c.json(), { error: 'Internal Server Error' });
    assert.deepEqual(await errorResponse('str').json(), { error: 'Internal Server Error' });
  } finally {
    console.error = orig;
  }
});

test('dispatch', async () => {
  const router = new Router<Handler>();
  router.add('GET', '/echo/{id}', ctx => json({ id: ctx.params.id, q: ctx.query.get('Q') }));
  router.add('GET', '/bad', () => { throw new BadRequest('坏'); });
  const get = (path: string, method = 'GET') => dispatch(router, deps, new Request('http://h' + path, { method }));
  assert.equal(await get('/none'), null);
  const ok = await get('/ECHO/aB?q=1');
  assert.deepEqual(await ok!.json(), { id: 'aB', q: '1' });
  assert.equal((await get('/bad'))!.status, 400);
  const head = await get('/echo/x', 'HEAD');
  assert.equal(head!.status, 200);
  assert.equal(head!.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(await head!.text(), '');
});
