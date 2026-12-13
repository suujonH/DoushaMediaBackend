import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { adminAuth } from '../src/sync/auth.ts';
import { LEASE_MS, acquireLease, requireLease, useLease } from '../src/sync/lease.ts';
import { HttpError } from '../src/http/errors.ts';
import { Query } from '../src/http/request.ts';
import { json } from '../src/http/response.ts';
import type { Ctx } from '../src/http/context.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';

const LEASE_DDL = 'CREATE TABLE IF NOT EXISTS SyncLease (Id INTEGER NOT NULL PRIMARY KEY CHECK (Id = 1), CenterId TEXT NOT NULL, Token TEXT NOT NULL, ExpiresAt INTEGER NOT NULL)';

for (const kind of DB_KINDS) {
  describe(`lease (${kind})`, () => {
    async function setup() {
      const deps = makeDeps({ kind });
      await deps.db.run(LEASE_DDL);
      return deps;
    }

    test('first acquire creates a lease', async () => {
      const deps = await setup();
      const now = deps.now();
      const r = await acquireLease(deps.db, 'A', null, now);
      assert.ok(r.ok);
      assert.equal(r.expiresAt, now + LEASE_MS);
      assert.ok(r.token.length > 0);
    });

    test('other center is refused with holder while valid', async () => {
      const deps = await setup();
      const now = deps.now();
      await acquireLease(deps.db, 'A', null, now);
      const r = await acquireLease(deps.db, 'B', null, now + 1000);
      assert.deepEqual(r, { ok: false, holder: 'A', expiresAt: now + LEASE_MS });
    });

    test('other center takes over after expiry', async () => {
      const deps = await setup();
      const now = deps.now();
      await acquireLease(deps.db, 'A', null, now);
      const r = await acquireLease(deps.db, 'B', null, now + LEASE_MS);
      assert.ok(r.ok);
      assert.equal(await useLease(deps.db, r.token, now + LEASE_MS + 1), null);
    });

    test('same center keeps token when previous token is passed, else gets a new one', async () => {
      const deps = await setup();
      const now = deps.now();
      const a = await acquireLease(deps.db, 'A', null, now);
      assert.ok(a.ok);
      const same = await acquireLease(deps.db, 'A', a.token, now + 10);
      assert.ok(same.ok);
      assert.equal(same.token, a.token);
      const nullToken = await acquireLease(deps.db, 'A', null, now + 20);
      assert.ok(nullToken.ok);
      assert.notEqual(nullToken.token, a.token);
      const wrong = await acquireLease(deps.db, 'A', 'stale', now + 30);
      assert.ok(wrong.ok);
      assert.notEqual(wrong.token, 'stale');
      assert.notEqual(wrong.token, nullToken.token);
    });

    test('useLease extends, rejects wrong/expired tokens', async () => {
      const deps = await setup();
      const now = deps.now();
      const a = await acquireLease(deps.db, 'A', null, now);
      assert.ok(a.ok);
      assert.equal(await useLease(deps.db, a.token, now + 100_000), null);
      // extended to now + 100s + 300s
      assert.equal(await useLease(deps.db, a.token, now + 100_000 + LEASE_MS - 1), null);
      const bad = await useLease(deps.db, 'wrong', now + 1);
      assert.equal(bad?.holder, 'A');
      const expired = await useLease(deps.db, a.token, now + 100_000 + 2 * LEASE_MS);
      assert.equal(expired?.holder, 'A');
    });

    test('requireLease throws 409 with holder body', async () => {
      const deps = await setup();
      const now = deps.now();
      const a = await acquireLease(deps.db, 'A', null, now);
      assert.ok(a.ok);
      await requireLease(deps.db, a.token, now);
      for (const bad of [undefined, null, '', 5, 'wrong']) {
        await assert.rejects(requireLease(deps.db, bad, now), (e: unknown) => {
          assert.ok(e instanceof HttpError);
          assert.equal(e.status, 409);
          assert.deepEqual(e.body, { holder: 'A', expiresAt: a.expiresAt });
          return true;
        });
      }
    });

    test('requireLease with no lease row gives empty holder', async () => {
      const deps = await setup();
      await assert.rejects(requireLease(deps.db, 'x', deps.now()), (e: unknown) => {
        assert.ok(e instanceof HttpError);
        assert.deepEqual(e.body, { holder: '', expiresAt: 0 });
        return true;
      });
    });
  });

  describe(`adminAuth (${kind})`, () => {
    const handler = adminAuth(() => json({ ok: true }));
    const call = (deps: ReturnType<typeof makeDeps>, headers: Record<string, string>) => {
      const req = new Request('http://x/sync/v1/lease', { method: 'POST', headers });
      const ctx: Ctx = { req, url: new URL(req.url), params: {}, query: new Query(new URL(req.url).searchParams), deps, session: null };
      return handler(ctx);
    };

    test('valid bearer passes', async () => {
      const res = await call(makeDeps({ kind }), { authorization: 'Bearer test-admin' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
    });

    test('missing or wrong bearer is 401', async () => {
      const deps = makeDeps({ kind });
      assert.equal((await call(deps, {})).status, 401);
      assert.equal((await call(deps, { authorization: 'Bearer nope' })).status, 401);
      assert.equal((await call(deps, { authorization: 'Basic test-admin' })).status, 401);
    });

    test('unset ADMIN_SECRET is 503', async () => {
      const res = await call(makeDeps({ kind, adminSecret: null }), { authorization: 'Bearer anything' });
      assert.equal(res.status, 503);
    });
  });
}
