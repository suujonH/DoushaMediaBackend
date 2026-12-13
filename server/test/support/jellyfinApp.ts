import assert from 'node:assert/strict';
import { ensureSchema } from '../../src/db/schema.ts';
import type { Handler } from '../../src/http/context.ts';
import { dispatch } from '../../src/http/context.ts';
import { Router } from '../../src/http/router.ts';
import { Ids } from '../../src/jellyfin/ids.ts';
import { registerLibraryRoutes } from '../../src/jellyfin/library.ts';
import { registerMediaPlaybackRoutes } from '../../src/jellyfin/media.ts';
import { StateStore } from '../../src/jellyfin/state.ts';
import { secretName } from '../../src/storage/access.ts';
import type { StorageConfig } from '../../src/sync/config.ts';
import { saveConfig } from '../../src/sync/config.ts';
import type { SyncRows } from '../../src/catalog/build.ts';
import { FakeS3 } from './fakeS3.ts';
import { makeDeps } from './deps.ts';
import type { DbKind } from './deps.ts';
import { TEST_CONFIG, TEST_STORAGE, seed, standardRows } from './fixtures.ts';

export const SECRET = JSON.stringify({ accessKeyId: 'minio', secretAccessKey: 'minio-secret', sessionToken: null });
export const n = (id: string): string => Ids.n(id);

export interface AppOptions {
  storage?: Partial<StorageConfig>;
  /** Edits the fixture rows before they are seeded. */
  rows?: (rows: SyncRows, ids: Record<string, string>) => void;
  noSecret?: boolean;
}

/** Jellyfin library/media routes over a seeded database, a FakeS3 behind deps.fetch and a logged-in regular user. */
export async function setupJellyfinApp(kind: DbKind, options: AppOptions = {}) {
  const deps = makeDeps({ kind });
  const { rows, ids } = standardRows();
  options.rows?.(rows, ids);
  await seed(deps.db, rows);
  await ensureSchema(deps.db);
  await saveConfig(deps.db, { ...TEST_CONFIG, storages: [{ ...TEST_STORAGE, ...options.storage }] });
  if (!options.noSecret) deps.secrets.set(secretName(TEST_STORAGE.id), SECRET);
  const s3 = new FakeS3();
  deps.setFetch(r => s3.handle(r));
  const state = new StateStore(deps.db, deps.now);
  const user = await state.createUser('bob', null, false);
  const token = (await state.createToken(user.id, 'dev', 'Dev', 'Web', '1')).token;
  const router = new Router<Handler>();
  registerLibraryRoutes(router);
  registerMediaPlaybackRoutes(router);

  /** Raw dispatch: null when no route matches. */
  const call = (method: string, path: string, auth: string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { ...headers };
    if (auth !== null) h.authorization = `MediaBrowser Token="${auth}"`;
    const init: RequestInit = { method, headers: h };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
    return dispatch(router, deps, new Request('http://test.local' + path, init));
  };
  const send = async (method: string, path: string, auth: string | null, body?: unknown, headers?: Record<string, string>): Promise<Response> => {
    const res = await call(method, path, auth, body, headers);
    assert.ok(res, 'route not found: ' + method + ' ' + path);
    return res;
  };
  const get = (path: string, auth: string | null = token, headers?: Record<string, string>): Promise<Response> => send('GET', path, auth, undefined, headers);
  const getJson = async <T = any>(path: string): Promise<T> => {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    return await res.json() as T;
  };
  return { deps, ids, s3, state, user, token, router, call, send, get, getJson };
}
