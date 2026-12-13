import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dispatch } from '../src/http/context.ts';
import type { Handler } from '../src/http/context.ts';
import { Router } from '../src/http/router.ts';
import { ensureSchema } from '../src/db/schema.ts';
import { Ids } from '../src/jellyfin/ids.ts';
import { registerPlaystateRoutes } from '../src/jellyfin/playstate.ts';
import { StateStore } from '../src/jellyfin/state.ts';
import { registerSystemRoutes } from '../src/jellyfin/system.ts';
import { registerUserRoutes } from '../src/jellyfin/users.ts';
import { saveConfig } from '../src/sync/config.ts';
import { TEST_CONFIG, seed, standardRows } from './support/fixtures.ts';
import { DB_KINDS, makeDeps } from './support/deps.ts';
import type { DbKind } from './support/deps.ts';

async function setup(kind: DbKind) {
  const deps = makeDeps({ kind });
  const { rows, ids } = standardRows();
  await seed(deps.db, rows);
  await saveConfig(deps.db, TEST_CONFIG);
  const router = new Router<Handler>();
  registerSystemRoutes(router);
  registerUserRoutes(router);
  registerPlaystateRoutes(router);
  const state = new StateStore(deps.db, deps.now);
  const call = async (method: string, path: string, options: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...options.headers };
    if (options.token) headers['x-emby-token'] = options.token;
    let body: string | undefined;
    if (options.body !== undefined) {
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      headers['content-type'] = 'application/json';
    }
    const res = await dispatch(router, deps, new Request('http://test.local' + path, { method, headers, body }));
    assert.ok(res, `no route for ${method} ${path}`);
    return res;
  };
  const json = async (res: Response) => JSON.parse(await res.text());
  return { deps, ids, state, call, json };
}

for (const kind of DB_KINDS) {
  describe(`jellyfin system/users/playstate (${kind})`, () => {
    test('public info, ping and branding need no auth; /System/Info does', async () => {
      const { call, json, state } = await setup(kind);
      const pub = await call('GET', '/system/info/PUBLIC');
      assert.equal(pub.status, 200);
      const info = await json(pub);
      assert.equal(info.ServerName, 'DoushaMedia (test)');
      assert.equal(info.Version, '12.4.0');
      assert.equal(info.StartupWizardCompleted, false);
      assert.equal(info.LocalAddress, 'http://test.local');
      assert.equal(info.Id, await state.getServerId());
      assert.equal((await call('GET', '/System/Info')).status, 401);
      assert.equal(await (await call('POST', '/System/Ping')).text(), '"Jellyfin Server"');
      assert.equal((await json(await call('GET', '/Branding/Configuration'))).SplashscreenEnabled, false);
      assert.equal(await (await call('GET', '/QuickConnect/Enabled')).text(), 'false');
      assert.equal((await json(await call('GET', '/Localization/Cultures'))).length, 3);
      assert.equal((await call('GET', '/Plugins')).status, 401);
    });

    test('startup wizard creates the first admin once', async () => {
      const { call, json, state } = await setup(kind);
      assert.deepEqual(await json(await call('GET', '/Startup/User')), { Name: 'admin', Password: '' });
      assert.equal((await call('POST', '/Startup/User', { body: { Name: '  ' } })).status, 400);
      assert.equal((await call('POST', '/Startup/User', { body: { name: ' root ', password: 'pw' } })).status, 204);
      assert.equal((await state.getUserByName('root'))?.isAdmin, true);
      assert.equal((await call('GET', '/Startup/User')).status, 403);
      assert.equal((await call('POST', '/Startup/User', { body: { Name: 'x' } })).status, 403);
      assert.equal((await json(await call('GET', '/System/Info/Public'))).StartupWizardCompleted, true);
      assert.equal((await call('POST', '/Startup/Complete')).status, 204);
    });

    test('authenticate, me, users, sessions, logout', async () => {
      const { call, json, state } = await setup(kind);
      const admin = await state.createUser('Admin', 'secret', true);
      await state.createUser('Bob', null, false);
      assert.equal((await call('POST', '/Users/AuthenticateByName', { body: { Username: 'admin', Pw: 'bad' } })).status, 401);
      assert.equal((await call('POST', '/Users/AuthenticateByName', { body: {} })).status, 401);
      const res = await call('POST', '/Users/AuthenticateByName', {
        body: { Username: ' Admin ', Pw: 'secret' },
        headers: { authorization: 'MediaBrowser Client="Web", Device="Fox", DeviceId="d1", Version="1.0"' },
      });
      assert.equal(res.status, 200);
      const auth = await json(res);
      assert.equal(auth.User.Name, 'Admin');
      assert.equal(auth.User.Id, admin.id);
      assert.equal(auth.User.Policy.IsAdministrator, true);
      assert.equal(auth.User.HasPassword, true);
      assert.equal(auth.SessionInfo.Client, 'Web');
      assert.equal(auth.SessionInfo.DeviceName, 'Fox');
      assert.equal(auth.ServerId, await state.getServerId());
      assert.ok(!('PrimaryImageTag' in auth.User));
      const token = auth.AccessToken as string;

      assert.equal((await json(await call('GET', '/Users/Me', { token }))).Name, 'Admin');
      assert.equal((await json(await call('GET', '/Users', { token }))).length, 2);
      assert.equal((await json(await call('GET', '/Users/Public'))).length, 2);
      assert.equal((await json(await call('GET', `/Users/${admin.id}`, { token }))).Id, admin.id);
      assert.equal((await call('GET', '/Users/nonsense', { token })).status, 404);
      assert.equal((await call('GET', `/Users/${Ids.n('0'.repeat(8) + '-0000-0000-0000-' + '1'.repeat(12))}`, { token })).status, 404);
      assert.equal((await call('GET', '/Users/Me')).status, 401);
      assert.equal((await call('GET', '/Users/x/Images/Primary')).status, 404);
      assert.equal((await call('GET', '/UserImage')).status, 404);

      const sessions = await json(await call('GET', '/Sessions', { token }));
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].UserName, 'Admin');
      assert.equal(sessions[0].Id.length, 32);
      assert.equal((await call('POST', '/Sessions/Capabilities/Full', { token, body: {} })).status, 204);

      assert.equal((await call('POST', '/Sessions/Logout', { token })).status, 204);
      assert.equal((await call('GET', '/Users/Me', { token })).status, 401);
    });

    test('non-admin sees only self; password changes', async () => {
      const { call, json, state } = await setup(kind);
      const admin = await state.createUser('admin', 'a', true);
      const bob = await state.createUser('bob', 'old', false);
      const bobToken = (await state.createToken(bob.id, 'd', 'n', 'c', 'v')).token;
      const adminToken = (await state.createToken(admin.id, 'd', 'n', 'c', 'v')).token;

      assert.equal((await json(await call('GET', '/Users', { token: bobToken }))).length, 1);
      assert.equal((await call('GET', `/Users/${admin.id}`, { token: bobToken })).status, 404);
      assert.equal((await json(await call('GET', '/Sessions', { token: bobToken }))).length, 1);
      assert.equal((await json(await call('GET', '/Sessions', { token: adminToken }))).length, 2);

      assert.equal((await call('POST', '/Users/Password', { token: bobToken, body: { CurrentPw: 'wrong', NewPw: 'x' } })).status, 403);
      assert.equal((await call('POST', '/Users/Password', { token: bobToken, body: { CurrentPw: 'old', NewPw: 'new' } })).status, 204);
      assert.equal((await call('POST', `/Users/${admin.id}/Password`, { token: bobToken, body: { NewPw: 'x' } })).status, 403);
      // An admin does not need the current password.
      assert.equal((await call('POST', `/Users/${bob.id}/Password`, { token: adminToken, body: { NewPw: 'again' } })).status, 204);
      const auth = await call('POST', '/Users/AuthenticateByName', { body: { Username: 'bob', Password: 'again' } });
      assert.equal(auth.status, 200);
      assert.equal((await call('POST', `/Users/${'1'.repeat(32)}/Password`, { token: adminToken, body: {} })).status, 404);
    });

    test('playback reporting: start, progress, stop with resume thresholds', async () => {
      const { call, json, state, ids } = await setup(kind);
      const user = await state.createUser('u', null, false);
      const token = (await state.createToken(user.id, 'd', 'n', 'c', 'v')).token;
      const movie = Ids.n(ids.movie!);
      const ticks = 7_200_000 * 10_000; // the fixture movie lasts 2 h
      const data = async () => json(await call('GET', `/UserItems/${movie}/UserData`, { token }));

      assert.equal((await call('POST', '/Sessions/Playing', { token })).status, 204);
      assert.equal((await call('POST', '/Sessions/Playing', { body: { ItemId: movie, PositionTicks: 5 } })).status, 401);
      assert.equal((await call('POST', '/Sessions/Playing', { token, body: { ItemId: movie } })).status, 204);
      assert.equal((await data()).PlaybackPositionTicks, 0);

      await call('POST', '/Sessions/Playing/Progress', { token, body: { itemId: movie, positionTicks: ticks / 2 } });
      assert.equal((await data()).PlaybackPositionTicks, ticks / 2);
      assert.ok((await data()).LastPlayedDate);

      // Stopping early (< 5%) clears the resume point; in the middle it keeps it.
      await call('POST', '/Sessions/Playing/Stopped', { token, body: { ItemId: movie, PositionTicks: 100 } });
      assert.equal((await data()).PlaybackPositionTicks, 0);
      await call('POST', '/Sessions/Playing/Stopped', { token, body: { ItemId: movie, PositionTicks: ticks / 2 } });
      let d = await data();
      assert.equal(d.PlaybackPositionTicks, ticks / 2);
      assert.equal(d.Played, false);

      // Past 90% counts as played.
      await call('POST', '/Sessions/Playing/Stopped', { token, body: { ItemId: movie, PositionTicks: ticks - 1 } });
      d = await data();
      assert.equal(d.Played, true);
      assert.equal(d.PlayCount, 1);
      assert.equal(d.PlaybackPositionTicks, 0);

      // Query-style reporting, both route forms.
      assert.equal((await call('POST', `/PlayingItems/${movie}`, { token })).status, 204);
      assert.equal((await call('POST', `/Users/${user.id}/PlayingItems/${movie}/Progress?PositionTicks=777`, { token })).status, 204);
      assert.equal((await data()).PlaybackPositionTicks, 777);
      assert.equal((await call('DELETE', `/PlayingItems/${movie}?positionTicks=${ticks - 1}`, { token })).status, 204);
      assert.equal((await data()).PlayCount, 2);

      // Unknown items and items without media are ignored.
      assert.equal((await call('POST', '/Sessions/Playing', { token, body: { ItemId: 'nope', PositionTicks: 1 } })).status, 204);
      assert.equal((await call('POST', '/Sessions/Playing', { token, body: { ItemId: Ids.n(ids.show!), PositionTicks: 1 } })).status, 204);
      assert.equal((await call('POST', '/Sessions/Playing/Ping', { token })).status, 204);
    });

    test('played, favorite and user data updates (folders cascade)', async () => {
      const { call, json, state, ids } = await setup(kind);
      const user = await state.createUser('u', null, false);
      const token = (await state.createToken(user.id, 'd', 'n', 'c', 'v')).token;
      const show = Ids.n(ids.show!);
      const ep1 = Ids.n(ids.ep1!);
      const ep2 = Ids.n(ids.ep2!);

      assert.equal((await call('POST', '/UserPlayedItems/nope', { token })).status, 404);
      const played = await json(await call('POST', `/UserPlayedItems/${show}?DatePlayed=2024-01-02T03:04:05Z`, { token }));
      assert.equal(played.Played, true);
      assert.equal(played.UnplayedItemCount, 0);
      assert.equal(played.ItemId, show);
      const e1 = await json(await call('GET', `/Users/${user.id}/Items/${ep1}/UserData`, { token }));
      assert.equal(e1.Played, true);
      assert.equal(e1.PlayCount, 1);
      assert.equal(e1.LastPlayedDate, '2024-01-02T03:04:05Z');
      // Marking played again does not count twice.
      await call('POST', `/Users/${user.id}/PlayedItems/${ep1}`, { token });
      assert.equal((await json(await call('GET', `/UserItems/${ep1}/UserData`, { token }))).PlayCount, 1);

      const unplayed = await json(await call('DELETE', `/UserPlayedItems/${ep2}`, { token }));
      assert.equal(unplayed.Played, false);
      assert.equal((await json(await call('GET', `/UserItems/${show}/UserData`, { token }))).UnplayedItemCount, 1);
      await call('DELETE', `/Users/${user.id}/PlayedItems/${show}`, { token });
      assert.equal((await json(await call('GET', `/UserItems/${ep1}/UserData`, { token }))).Played, false);

      const fav = await json(await call('POST', `/UserFavoriteItems/${ep1}`, { token }));
      assert.equal(fav.IsFavorite, true);
      assert.equal((await json(await call('DELETE', `/Users/${user.id}/FavoriteItems/${ep1}`, { token }))).IsFavorite, false);
      assert.equal((await call('POST', '/UserFavoriteItems/nope', { token })).status, 404);

      const updated = await json(await call('POST', `/UserItems/${ep2}/UserData`, {
        token, body: { IsFavorite: true, PlaybackPositionTicks: 42, PlayCount: 3, LastPlayedDate: '2024-05-06T07:08:09Z' } }));
      assert.equal(updated.IsFavorite, true);
      assert.equal(updated.PlaybackPositionTicks, 42);
      assert.equal(updated.PlayCount, 3);
      assert.equal(updated.LastPlayedDate, '2024-05-06T07:08:09Z');
      const viaFolder = await json(await call('POST', `/Users/${user.id}/Items/${show}/UserData`, { token, body: { Played: true } }));
      assert.equal(viaFolder.Played, true);
      assert.equal((await json(await call('GET', `/UserItems/${ep2}/UserData`, { token }))).Played, true);
      assert.equal((await call('GET', '/UserItems/nope/UserData', { token })).status, 404);
      assert.equal((await call('POST', '/UserItems/nope/UserData', { token, body: {} })).status, 404);
      assert.equal((await call('POST', `/UserItems/${ep2}/Rating`, { token })).status, 200);
      assert.equal((await call('GET', `/UserItems/${ep2}/UserData`)).status, 401);
    });

    test('display preferences: defaults, PascalCase storage, per client', async () => {
      const { call, json, state } = await setup(kind);
      const user = await state.createUser('u', null, false);
      const token = (await state.createToken(user.id, 'd', 'n', 'c', 'v')).token;
      const fresh = await json(await call('GET', '/DisplayPreferences/home?client=web', { token }));
      assert.equal(fresh.Id, 'home');
      assert.equal(fresh.Client, 'web');
      assert.equal(fresh.SortBy, 'SortName');
      assert.deepEqual(fresh.CustomPrefs, {});

      const save = await call('POST', '/DisplayPreferences/home?client=web', { token, body: { sortBy: 'Name', customPrefs: { a: '1' }, ShowSidebar: true, dropped: null } });
      assert.equal(save.status, 204);
      const saved = await json(await call('GET', '/DisplayPreferences/home?client=web', { token }));
      assert.equal(saved.SortBy, 'Name');
      assert.deepEqual(saved.CustomPrefs, { a: '1' });
      assert.equal(saved.ShowSidebar, true);
      assert.equal(saved.SortOrder, 'Ascending');
      assert.ok(!('Dropped' in saved));
      assert.equal((await json(await call('GET', '/DisplayPreferences/home?client=other', { token }))).SortBy, 'SortName');
      assert.equal((await call('POST', '/DisplayPreferences/home', { token, body: '[1]' })).status, 204);
      assert.equal((await call('GET', '/DisplayPreferences/home')).status, 401);
    });
  });
}
