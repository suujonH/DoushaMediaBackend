import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ensureSchema } from '../src/db/schema.ts';
import { StateStore, hashPassword, verifyPassword } from '../src/jellyfin/state.ts';
import { Ids } from '../src/jellyfin/ids.ts';
import { authenticate, parseClient } from '../src/jellyfin/auth.ts';
import { Query } from '../src/http/request.ts';
import type { Ctx } from '../src/http/context.ts';
import { pbkdf2Sha256, base64 } from '../src/util/crypto.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';

for (const kind of DB_KINDS) {
  describe(`state (${kind})`, () => {
    async function setup() {
      const deps = makeDeps({ kind });
      await ensureSchema(deps.db);
      return { deps, state: new StateStore(deps.db, deps.now) };
    }

    test('users and password verification', async () => {
      const { state } = await setup();
      assert.equal(await state.hasUsers(), false);
      const user = await state.createUser('Alice', 'secret', true);
      assert.match(user.id, /^[0-9a-f]{32}$/);
      assert.match(user.passwordHash!, /^pbkdf2-sha256\$100000\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
      assert.equal(await state.hasAdmin(), true);
      const loaded = (await state.getUserByName('alice'))!;
      assert.equal(loaded.id, user.id);
      assert.equal(loaded.isAdmin, true);
      assert.equal(await verifyPassword(loaded, 'secret'), true);
      assert.equal(await verifyPassword(loaded, 'wrong'), false);
      assert.equal(await verifyPassword(loaded, null), false);
      const open = await state.createUser('Bob', null, false);
      assert.equal(open.passwordHash, null);
      assert.equal(await verifyPassword(open, ''), true);
      assert.equal(await verifyPassword(open, 'x'), false);
      await state.setPassword(open.id, 'pw');
      assert.equal(await verifyPassword((await state.getUser(open.id))!, 'pw'), true);
      assert.ok((await state.getServerId()).length === 32);
    });

    test('hash format is compatible with the C# one', async () => {
      const salt = new Uint8Array(16).map((_, i) => i);
      const hash = await pbkdf2Sha256('pw', salt, 100000, 32);
      const user = { id: 'x', name: 'x', passwordHash: `pbkdf2-sha256$100000$${base64(salt)}$${base64(hash)}`, isAdmin: false, createdAt: 0, lastLoginAt: null, lastActivityAt: null };
      assert.equal(await verifyPassword(user, 'pw'), true);
      assert.equal(await verifyPassword({ ...user, passwordHash: 'garbage' }, 'pw'), false);
      assert.notEqual(await hashPassword('pw'), await hashPassword('pw'));
    });

    test('deleting a user removes tokens, play state and preferences', async () => {
      const { state } = await setup();
      const a = await state.createUser('a', null, false);
      const b = await state.createUser('b', null, false);
      const ta = await state.createToken(a.id, 'dev', 'Dev', 'Web', '1');
      await state.createToken(b.id, 'dev', 'Dev', 'Web', '1');
      await state.updateUserData(a.id, ['i1', 'i2'], d => { d.played = true; d.playCount++; });
      await state.updateUserData(b.id, ['i1'], d => { d.isFavorite = true; });
      await state.setDisplayPreferences(a.id, 'p', 'c', '{}');
      await state.deleteUser(a.id);
      assert.equal(await state.getUser(a.id), null);
      assert.equal(await state.getToken(ta.token), null);
      assert.equal((await state.getUserData(a.id)).size, 0);
      assert.equal(await state.getDisplayPreferences(a.id, 'p', 'c'), null);
      assert.equal((await state.getTokens(b.id)).length, 1);
      assert.equal((await state.getUserData(b.id)).get('i1')?.isFavorite, true);
    });

    test('tokens: one per device, user data upsert', async () => {
      const { state, deps } = await setup();
      const u = await state.createUser('u', null, false);
      const t1 = await state.createToken(u.id, 'd1', 'n', 'c', 'v');
      const t2 = await state.createToken(u.id, 'd1', 'n', 'c', 'v');
      assert.equal(await state.getToken(t1.token), null);
      assert.ok(await state.getToken(t2.token));
      deps.clock.now += 5000;
      await state.touchToken(t2.token);
      assert.equal((await state.getToken(t2.token))!.lastSeenAt, deps.now());
      await state.updateUserData(u.id, ['i'], d => { d.playbackPositionTicks = 42; });
      await state.updateUserData(u.id, ['i'], d => { d.playCount += 1; });
      const d = (await state.getUserData(u.id)).get('i')!;
      assert.equal(d.playbackPositionTicks, 42);
      assert.equal(d.playCount, 1);
      await state.setDisplayPreferences(u.id, 'p', 'c', '{"a":1}');
      await state.setDisplayPreferences(u.id, 'p', 'c', '{"a":2}');
      assert.equal(await state.getDisplayPreferences(u.id, 'p', 'c'), '{"a":2}');
      await state.deleteToken(t2.token);
      assert.equal((await state.getTokens(null)).length, 0);
    });

    test('authenticate by header, query and API key', async () => {
      const { state, deps } = await setup();
      const u = await state.createUser('u', null, true);
      const t = await state.createToken(u.id, 'd', 'n', 'c', 'v');
      const mk = (url: string, headers: Record<string, string>): Ctx => {
        const parsed = new URL(url);
        return { req: new Request(url, { headers }), url: parsed, params: {}, query: new Query(parsed.searchParams), deps, session: null };
      };
      const h = await authenticate(mk('http://x/a', { authorization: `MediaBrowser Client="Web", Device="Fox%20", DeviceId="d1", Version="1.0", Token="${t.token}"` }));
      assert.equal(h?.user.id, u.id);
      assert.equal(h?.client.device, 'Fox ');
      assert.equal((await authenticate(mk(`http://x/a?API_KEY=${t.token}`, {})))?.user.id, u.id);
      assert.equal(await authenticate(mk('http://x/a?api_key=nope', {})), null);
      assert.equal(await authenticate(mk('http://x/a', {})), null);
      deps.secrets.set('API_KEY', 'k');
      assert.equal((await authenticate(mk('http://x/a', { 'x-emby-token': 'k' })))?.tokenRecord, null);
    });
  });
}

describe('ids and client parsing', () => {
  test('Ids.parse accepts N and D formats', () => {
    const n = '0123456789abcdef0123456789abcdef';
    assert.equal(Ids.parse(n), n);
    assert.equal(Ids.parse('01234567-89AB-cdef-0123-456789abcdef'), n);
    assert.equal(Ids.parse('{01234567-89ab-cdef-0123-456789abcdef}'), n);
    assert.equal(Ids.parse('nope'), null);
    assert.equal(Ids.parse(null), null);
    assert.equal(Ids.n('01234567-89AB-cdef-0123-456789abcdef'), n);
  });

  test('parseClient ignores unknown schemes', () => {
    const c = parseClient(new Headers({ authorization: 'Bearer abc' }), new Query(new URLSearchParams()));
    assert.equal(c.token, null);
  });
});
