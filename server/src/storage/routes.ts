import type { Ctx, Handler } from '../http/context.ts';
import { errorJson } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { getConfig } from '../sync/config.ts';
import { constantTimeEqual } from '../util/crypto.ts';
import { createStorageAccess, mediaSignature } from './access.ts';

async function serveMedia(ctx: Ctx): Promise<Response> {
  const storageId = ctx.params.storageId ?? '';
  const key = ctx.params.key ?? '';
  const e = ctx.query.get('e') ?? '';
  const s = ctx.query.get('s') ?? '';
  const exp = /^\d{1,15}$/.test(e) ? Number(e) : NaN;
  if (!Number.isSafeInteger(exp) || exp * 1000 <= ctx.deps.now()) return errorJson(403, '链接无效或已过期');
  const expected = await mediaSignature(ctx.deps, storageId, key, exp);
  if (!constantTimeEqual(s, expected)) return errorJson(403, '链接无效或已过期');

  const config = await getConfig(ctx.deps.db, ctx.deps.now());
  const access = createStorageAccess(ctx.deps, config, ctx.url.origin);
  const storage = access.find(storageId);
  if (!storage) return errorJson(404, '存储不存在');
  return access.fetchObject(storage, key, ctx.req);
}

export function registerMediaRoutes(router: Router<Handler>): void {
  router.add('GET', '/media/{storageId}/{*key}', serveMedia);
}
