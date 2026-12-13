import type { Db } from '../db/db.ts';
import { stmt } from '../db/db.ts';
import { BadRequest } from '../http/errors.ts';

export interface StorageConfig {
  id: string;
  kind: 'R2' | 'S3';
  bucket: string;
  host: string;
  region: string;
  useHttp: boolean;
  forcePathStyle: boolean;
  accessMode: 'Backend' | 'Worker';
  delivery: 'Hmac' | 'Proxy';
  hmacTtlSeconds: number | null;
  cacheControl: string | null;
  isDefaultStreaming: boolean;
}
export interface WorkerConfig { id: string; name: string; tokenHash: string }
export interface BackendConfig { storages: StorageConfig[]; workers: WorkerConfig[]; updatedAt: number }

export const EMPTY_CONFIG: BackendConfig = { storages: [], workers: [], updatedAt: 0 };

const CACHE_MS = 30_000;
const cache = new WeakMap<Db, { config: BackendConfig; loadedAt: number }>();

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

function parseStorage(raw: unknown): StorageConfig | null {
  if (!isObject(raw)) return null;
  const { id, kind, accessMode, bucket } = raw;
  if (!nonEmpty(id)) return null;
  if (kind !== 'R2' && kind !== 'S3') return null;
  if (accessMode !== 'Backend' && accessMode !== 'Worker') return null;
  if (!nonEmpty(bucket)) return null;

  // Null/blank region and endpoint are valid: R2 -> auto, S3 -> AWS default host.
  const regionText = typeof raw.region === 'string' ? raw.region.trim() : '';
  const region = regionText !== '' ? regionText : kind === 'R2' ? 'auto' : 'us-east-1';
  const endpointText = typeof raw.endpoint === 'string'
    ? raw.endpoint.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    : '';
  const host = endpointText !== '' ? endpointText : `s3.${region}.amazonaws.com`;

  const ttl = raw.hmacTtlSeconds;
  return {
    id,
    kind,
    bucket,
    host,
    region,
    useHttp: raw.useHttp === true,
    forcePathStyle: typeof raw.forcePathStyle === 'boolean' ? raw.forcePathStyle : true,
    accessMode,
    delivery: raw.delivery === 'Proxy' ? 'Proxy' : 'Hmac',
    hmacTtlSeconds: typeof ttl === 'number' && Number.isInteger(ttl) && ttl > 0 ? ttl : null,
    cacheControl: nonEmpty(raw.cacheControl) ? raw.cacheControl : null,
    isDefaultStreaming: raw.isDefaultStreaming === true,
  };
}

function parseWorker(raw: unknown): WorkerConfig | null {
  if (!isObject(raw)) return null;
  const { id, name, tokenHash } = raw;
  if (!nonEmpty(id) || !nonEmpty(name) || !nonEmpty(tokenHash)) return null;
  return { id, name, tokenHash: tokenHash.toLowerCase() };
}

export function parseConfig(body: unknown, now: number): BackendConfig {
  if (!isObject(body) || !Array.isArray(body.storages) || !Array.isArray(body.workers)) {
    throw new BadRequest('配置格式错误');
  }
  const storages: StorageConfig[] = [];
  let hasDefault = false;
  for (const item of body.storages) {
    const storage = parseStorage(item);
    if (!storage) continue;
    if (storage.isDefaultStreaming) {
      if (hasDefault) storage.isDefaultStreaming = false;
      hasDefault = true;
    }
    storages.push(storage);
  }
  const workers: WorkerConfig[] = [];
  for (const item of body.workers) {
    const worker = parseWorker(item);
    if (worker) workers.push(worker);
  }
  return { storages, workers, updatedAt: now };
}

export async function getConfig(db: Db, now: number): Promise<BackendConfig> {
  const hit = cache.get(db);
  if (hit && now - hit.loadedAt < CACHE_MS) return hit.config;
  let config = EMPTY_CONFIG;
  const row = await db.first<{ Value: string }>("SELECT Value FROM SyncMeta WHERE Key = 'Config'");
  if (row && typeof row.Value === 'string') {
    try {
      // Stored form is already normalized (has host, not endpoint), so it is not re-parsed.
      const parsed: unknown = JSON.parse(row.Value);
      if (isObject(parsed) && Array.isArray(parsed.storages) && Array.isArray(parsed.workers)) {
        config = parsed as unknown as BackendConfig;
      }
    } catch {
      config = EMPTY_CONFIG;
    }
  }
  cache.set(db, { config, loadedAt: now });
  return config;
}

export async function saveConfig(db: Db, config: BackendConfig): Promise<void> {
  await db.batch([
    stmt(
      "INSERT INTO SyncMeta (Key, Value) VALUES ('Config', ?) ON CONFLICT (Key) DO UPDATE SET Value = excluded.Value",
      JSON.stringify(config),
    ),
  ]);
  cache.delete(db);
}

export function findStorage(config: BackendConfig, id: string | null): StorageConfig | null {
  if (id === null) return config.storages.find(s => s.isDefaultStreaming) ?? null;
  const lower = id.toLowerCase();
  return config.storages.find(s => s.id.toLowerCase() === lower) ?? null;
}
