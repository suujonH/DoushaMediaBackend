import type { Ctx, Handler } from '../http/context.ts';
import { BadRequest } from '../http/errors.ts';
import { bearerToken, readJson } from '../http/request.ts';
import { errorJson, json } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { getConfig } from '../sync/config.ts';
import { sha256Hex } from '../util/crypto.ts';

const MAX_ERROR = 2000;
const MAX_LOG = 64000;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Returns the worker id of the Bearer token, or null when it matches no configured worker. */
async function authenticate(ctx: Ctx): Promise<string | null> {
  const token = bearerToken(ctx.req);
  if (token === null) return null;
  const hash = await sha256Hex(token);
  const config = await getConfig(ctx.deps.db, ctx.deps.now());
  return config.workers.find(w => w.tokenHash === hash)?.id ?? null;
}

function checkPrefix(jobId: string, prefix: unknown): string {
  if (typeof prefix !== 'string' || !prefix.startsWith(`media/${jobId}-`) || !prefix.endsWith('/')) {
    throw new BadRequest('prefix 格式错误');
  }
  return prefix;
}

// First report per (jobId, prefix) wins; repeats return the same seq.
async function record(ctx: Ctx, jobId: string, prefix: string, row: Record<string, unknown>): Promise<Response> {
  const db = ctx.deps.db;
  const rowKey = JSON.stringify([jobId, prefix]);
  await db.run(
    "INSERT INTO RemoteChange (TableName, RowKey, Op, Row, CreatedAt) VALUES ('JobReport', ?, 'U', ?, ?) ON CONFLICT (TableName, RowKey) DO NOTHING",
    rowKey, JSON.stringify(row), ctx.deps.now());
  const found = await db.first<{ Seq: number }>(
    "SELECT Seq FROM RemoteChange WHERE TableName = 'JobReport' AND RowKey = ?", rowKey);
  if (!found) throw new Error('报告写入失败');
  return json({ seq: Number(found.Seq) });
}

async function complete(ctx: Ctx): Promise<Response> {
  const workerId = await authenticate(ctx);
  if (workerId === null) return errorJson(401, 'Worker 令牌无效');
  const jobId = ctx.params.jobId ?? '';
  const body = await readJson(ctx.req);
  if (!isObject(body)) throw new BadRequest('请求格式错误');
  const prefix = checkPrefix(jobId, body.prefix);
  const manifest = body.manifest;
  if (!isObject(manifest) || typeof manifest.sourceSha256 !== 'string') throw new BadRequest('manifest 格式错误');
  return record(ctx, jobId, prefix, {
    workerId, kind: 'complete', prefix, manifest, error: null, log: null, reportedAt: ctx.deps.now(),
  });
}

async function fail(ctx: Ctx): Promise<Response> {
  const workerId = await authenticate(ctx);
  if (workerId === null) return errorJson(401, 'Worker 令牌无效');
  const jobId = ctx.params.jobId ?? '';
  const body = await readJson(ctx.req);
  if (!isObject(body)) throw new BadRequest('请求格式错误');
  const prefix = checkPrefix(jobId, body.prefix);
  if (typeof body.error !== 'string' || body.error.trim() === '') throw new BadRequest('error 不能为空');
  if (body.log !== undefined && body.log !== null && typeof body.log !== 'string') throw new BadRequest('log 格式错误');
  const log = typeof body.log === 'string' ? body.log.slice(0, MAX_LOG) : null;
  return record(ctx, jobId, prefix, {
    workerId, kind: 'fail', prefix, manifest: null, error: body.error.slice(0, MAX_ERROR), log, reportedAt: ctx.deps.now(),
  });
}

export function registerReportRoutes(router: Router<Handler>): void {
  router.add('POST', '/report/v1/jobs/{jobId}/complete', complete);
  router.add('POST', '/report/v1/jobs/{jobId}/fail', fail);
}
