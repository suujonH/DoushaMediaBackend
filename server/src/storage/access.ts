import type { Db } from '../db/db.ts';
import type { AppDeps } from '../env.ts';
import { HttpError } from '../http/errors.ts';
import type { BackendConfig, StorageConfig } from '../sync/config.ts';
import { findStorage } from '../sync/config.ts';
import { base64Url, hmacSha256 } from '../util/crypto.ts';
import type { AwsCredentials } from './sigv4.ts';
import { EMPTY_SHA256, presign, signHeaders, uriEncode } from './sigv4.ts';

export class StorageUnavailable extends HttpError {
  constructor(message: string) {
    super(503, message);
  }
}

export interface StorageAccess {
  find(id: string | null): StorageConfig | null;
  url(storage: StorageConfig, key: string): Promise<string>;
  getText(storage: StorageConfig, key: string): Promise<string | null>;
  fetchObject(storage: StorageConfig, key: string, request: Request): Promise<Response>;
}

const DEFAULT_TTL = 21600;
const URL_CACHE_MAX = 5000;
const TEXT_CACHE_MAX = 500;
const DEFAULT_CACHE_CONTROL = 'public, max-age=31536000, immutable';
const FORWARD_HEADERS = ['range', 'if-none-match', 'if-modified-since'];
const KEPT_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];

// Caches are per Db (tests create many databases in one process).
const urlCache = new WeakMap<Db, Map<string, { url: string; expiresAt: number }>>();
const textCache = new WeakMap<Db, Map<string, string>>();

function cacheOf<V>(store: WeakMap<Db, Map<string, V>>, db: Db): Map<string, V> {
  let map = store.get(db);
  if (!map) {
    map = new Map();
    store.set(db, map);
  }
  return map;
}

export function secretName(storageId: string): string {
  return 'STORAGE_' + storageId.replaceAll('-', '').toUpperCase();
}

const encodeKey = (key: string): string => key.split('/').map(s => uriEncode(s, false)).join('/');

export function objectUrl(storage: StorageConfig, key: string): URL {
  const proto = storage.useHttp ? 'http' : 'https';
  const encoded = encodeKey(key);
  if (storage.forcePathStyle) return new URL(`${proto}://${storage.host}/${uriEncode(storage.bucket, false)}/${encoded}`);
  return new URL(`${proto}://${storage.bucket}.${storage.host}/${encoded}`);
}

export async function mediaSignature(deps: AppDeps, storageId: string, key: string, exp: number): Promise<string> {
  const secret = deps.secret('ADMIN_SECRET');
  if (!secret) throw new StorageUnavailable('ADMIN_SECRET 未设置');
  const derived = await hmacSha256(secret, 'dousha-media');
  return base64Url(await hmacSha256(derived, `${storageId}\n${key}\n${exp}`));
}

function credentialsOf(deps: AppDeps, storage: StorageConfig): AwsCredentials {
  const raw = deps.secret(secretName(storage.id));
  const missing = (): never => {
    throw new StorageUnavailable(
      storage.accessMode === 'Backend' ? `存储 ${storage.id} 由本地后端访问，当前服务没有凭据` : `存储 ${storage.id} 没有凭据`,
    );
  };
  if (!raw) return missing();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return missing();
  }
  if (typeof parsed !== 'object' || parsed === null) return missing();
  const o = parsed as Record<string, unknown>;
  if (typeof o.accessKeyId !== 'string' || typeof o.secretAccessKey !== 'string' || o.accessKeyId === '' || o.secretAccessKey === '') {
    return missing();
  }
  return {
    accessKeyId: o.accessKeyId,
    secretAccessKey: o.secretAccessKey,
    sessionToken: typeof o.sessionToken === 'string' && o.sessionToken !== '' ? o.sessionToken : null,
  };
}

export function createStorageAccess(deps: AppDeps, config: BackendConfig, origin: string): StorageAccess {
  async function upstream(storage: StorageConfig, key: string, extra: Record<string, string>): Promise<Response> {
    const cred = credentialsOf(deps, storage);
    const url = objectUrl(storage, key);
    const signed = await signHeaders(
      { method: 'GET', url, region: storage.region, service: 's3' },
      cred,
      {},
      EMPTY_SHA256,
      new Date(deps.now()),
    );
    // Forwarded headers are deliberately not part of the signature.
    return deps.fetch(new Request(url, { method: 'GET', headers: { ...signed, ...extra } }));
  }

  return {
    find: id => findStorage(config, id),

    async url(storage, key) {
      if (storage.delivery === 'Proxy') {
        const exp = Math.ceil((deps.now() / 1000 + DEFAULT_TTL) / 3600) * 3600;
        const sig = await mediaSignature(deps, storage.id, key, exp);
        return `${origin}/media/${encodeURIComponent(storage.id)}/${encodeKey(key)}?e=${exp}&s=${sig}`;
      }
      const ttl = storage.hmacTtlSeconds ?? DEFAULT_TTL;
      const cache = cacheOf(urlCache, deps.db);
      const cacheKey = `${storage.id}\n${key}`;
      const now = deps.now();
      const hit = cache.get(cacheKey);
      if (hit && hit.expiresAt > now) return hit.url;
      const cred = credentialsOf(deps, storage);
      const url = await presign({ method: 'GET', url: objectUrl(storage, key), region: storage.region, service: 's3' }, cred, ttl, new Date(now));
      if (cache.size > URL_CACHE_MAX) cache.clear();
      cache.set(cacheKey, { url, expiresAt: now + (ttl / 4) * 1000 });
      return url;
    },

    async getText(storage, key) {
      const cache = cacheOf(textCache, deps.db);
      const cacheKey = `${storage.id}\n${key}`;
      const hit = cache.get(cacheKey);
      if (hit !== undefined) return hit;
      const res = await upstream(storage, key, {});
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`存储读取失败（HTTP ${res.status}）`);
      }
      const text = await res.text();
      if (cache.size >= TEXT_CACHE_MAX) cache.clear();
      cache.set(cacheKey, text);
      return text;
    },

    async fetchObject(storage, key, request) {
      const extra: Record<string, string> = {};
      for (const name of FORWARD_HEADERS) {
        const value = request.headers.get(name);
        if (value) extra[name] = value;
      }
      const res = await upstream(storage, key, extra);
      if (!(res.ok || res.status === 304)) {
        await res.body?.cancel();
        return new Response(JSON.stringify({ error: `存储返回 HTTP ${res.status}` }), {
          status: res.status,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        });
      }
      const headers = new Headers();
      for (const name of KEPT_HEADERS) {
        const value = res.headers.get(name);
        if (value) headers.set(name, value);
      }
      headers.set('cache-control', storage.cacheControl ?? DEFAULT_CACHE_CONTROL);
      return new Response(res.status === 304 ? null : res.body, { status: res.status, headers });
    },
  };
}
