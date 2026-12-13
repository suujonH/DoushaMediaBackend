import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ensureSchema } from '../src/db/schema.ts';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { registerAdminUserRoutes } from '../src/admin/users.ts';
import { StateStore } from '../src/jellyfin/state.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import type { DbKind } from './support/deps.ts';

const router = new Router<Handler>();
registerAdminUserRoutes(router);

async function setup(kind: DbKind, adminSecret: string | null = 'test-admin') {
  const deps = makeDeps({ kind, adminSecret });
  await ensureSchema(deps.db);
  const state = new StateStore(deps.db, deps.now);
  const call = async (method: string, path: string, body?: unknown, auth: string | null = 'Bearer test-admin') => {
    const headers: Record<string, string> = {};
    if (auth) headers.authorization = auth;
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await dispatch(router, deps, new Request('http://backend.test' + path, init));
    assert.ok(res, 'route not found: ' + path);
    return { status: res.status, body: JSON.parse(await res.text()) as any };
  };
  return { deps, state, call };
}

for (const kind of DB_KINDS) {
  describe(`admin users (${kind})`, () => {
    test('auth', async () => {
      const { call } = await setup(kind);
      assert.equal((await call('GET', '/admin/v1/users', undefined, null)).status, 401);
      assert.equal((await call('GET', '/admin/v1/users', undefined, 'Bearer nope')).status, 401);
      const unset = await setup(kind, null);
      assert.equal((await unset.call('GET', '/admin/v1/users')).status, 503);
    });

    test('create and list sorted', async () => {
      const { call } = await setup(kind);
      const b = await call('POST', '/admin/v1/users', { name: 'bob', password: 'pw' });
      assert.equal(b.status, 200);
      assert.match(b.body.id, /^[0-9a-f]{32}$/);
      await call('POST', '/admin/v1/users', { name: 'alice', isAdmin: true });
      const r = await call('GET', '/admin/v1/users');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.users.map((u: any) => u.name), ['alice', 'bob']);
      assert.deepEqual(r.body.users[0], { id: r.body.users[0].id, name: 'alice', isAdmin: true, hasPassword: false, lastLoginAt: null });
      assert.equal(r.body.users[1].hasPassword, true);
    });

    test('create validation', async () => {
      const { call } = await setup(kind);
      assert.equal((await call('POST', '/admin/v1/users', { name: '  ' })).status, 400);
      assert.equal((await call('POST', '/admin/v1/users', {})).status, 400);
      assert.equal((await call('POST', '/admin/v1/users', '{bad')).status, 400);
      await call('POST', '/admin/v1/users', { name: 'Bob' });
      const dup = await call('POST', '/admin/v1/users', { name: 'bOB' });
      assert.equal(dup.status, 409);
      assert.deepEqual(dup.body, { error: '用户名已存在' });
    });

    test('update name, password, admin', async () => {
      const { call, state } = await setup(kind);
      const a = (await call('POST', '/admin/v1/users', { name: 'a', isAdmin: true })).body.id;
      const b = (await call('POST', '/admin/v1/users', { name: 'b' })).body.id;
      assert.equal((await call('PUT', `/admin/v1/users/${b}`, { name: 'c', isAdmin: true, password: 'x' })).status, 200);
      let u = (await state.getUser(b))!;
      assert.equal(u.name, 'c');
      assert.equal(u.isAdmin, true);
      assert.ok(u.passwordHash);
      assert.equal((await call('PUT', `/admin/v1/users/${b}`, { password: '' })).status, 200);
      assert.equal((await state.getUser(b))!.passwordHash, null);
      const dup = await call('PUT', `/admin/v1/users/${b}`, { name: 'A' });
      assert.deepEqual([dup.status, dup.body], [409, { error: '用户名已存在' }]);
      // same name (different case) on itself is fine
      assert.equal((await call('PUT', `/admin/v1/users/${b}`, { name: 'C' })).status, 200);
      const nf = await call('PUT', '/admin/v1/users/' + '0'.repeat(32), {});
      assert.deepEqual([nf.status, nf.body], [404, { error: '用户不存在' }]);
      // two admins: demoting one works, then the last cannot be demoted
      assert.equal((await call('PUT', `/admin/v1/users/${b}`, { isAdmin: false })).status, 200);
      const last = await call('PUT', `/admin/v1/users/${a}`, { isAdmin: false });
      assert.deepEqual([last.status, last.body], [409, { error: '至少保留一个管理员' }]);
      u = (await state.getUser(a))!;
      assert.equal(u.isAdmin, true);
    });

    test('password change revokes tokens', async () => {
      const { call, state } = await setup(kind);
      const id = (await call('POST', '/admin/v1/users', { name: 'a', password: 'p' })).body.id;
      const other = (await call('POST', '/admin/v1/users', { name: 'o' })).body.id;
      await state.createToken(id, 'd1', null, null, null);
      await state.createToken(other, 'd2', null, null, null);
      await call('PUT', `/admin/v1/users/${id}`, { name: 'a2' });
      assert.equal((await state.getTokens(id)).length, 1);
      await call('PUT', `/admin/v1/users/${id}`, { password: 'new' });
      assert.equal((await state.getTokens(id)).length, 0);
      assert.equal((await state.getTokens(other)).length, 1);
    });

    test('delete', async () => {
      const { call, state } = await setup(kind);
      const a = (await call('POST', '/admin/v1/users', { name: 'a', isAdmin: true })).body.id;
      const b = (await call('POST', '/admin/v1/users', { name: 'b' })).body.id;
      await state.createToken(b, 'd', null, null, null);
      await state.updateUserData(b, ['item1'], d => { d.played = true; });
      const last = await call('DELETE', `/admin/v1/users/${a}`);
      assert.deepEqual([last.status, last.body], [409, { error: '至少保留一个管理员' }]);
      assert.deepEqual(await call('DELETE', `/admin/v1/users/${b}`), { status: 200, body: {} });
      assert.equal(await state.getUser(b), null);
      assert.equal((await state.getTokens(b)).length, 0);
      assert.equal((await state.getUserData(b)).size, 0);
      assert.equal((await call('DELETE', `/admin/v1/users/${b}`)).status, 404);
    });
  });
}
