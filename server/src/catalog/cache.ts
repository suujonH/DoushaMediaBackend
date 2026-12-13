import type { Db } from '../db/db.ts';
import { ensureSchema } from '../db/schema.ts';
import type { AppDeps } from '../env.ts';
import { getConfig } from '../sync/config.ts';
import { buildCatalog, loadRows } from './build.ts';
import type { Catalog } from './models.ts';

const cache = new WeakMap<Db, { key: string; promise: Promise<Catalog> }>();

/** The current catalog; rebuilt when the synced catalog version or the storage config changes. */
export async function getCatalog(deps: AppDeps): Promise<Catalog> {
  const db = deps.db;
  await ensureSchema(db);
  const meta = await db.all<{ Key: string; Value: string }>(
    "SELECT Key, Value FROM SyncMeta WHERE Key IN ('CatalogVersion', 'LastSyncAt')",
  );
  const value = (key: string): string => String(meta.find(m => m.Key === key)?.Value ?? '0');
  const config = await getConfig(db, deps.now());
  const version = value('CatalogVersion');
  const key = `${version}|${config.updatedAt}`;

  const hit = cache.get(db);
  if (hit && hit.key === key) return hit.promise;

  const lastSync = Number(value('LastSyncAt'));
  const promise = loadRows(db).then(rows => buildCatalog(rows, config, version, Number.isFinite(lastSync) ? lastSync : 0));
  const entry = { key, promise };
  cache.set(db, entry);
  promise.catch(() => {
    if (cache.get(db) === entry) cache.delete(db);
  });
  return promise;
}
