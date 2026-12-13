// /admin/v1/users: user management for MediaCenter (Bearer ADMIN_SECRET).
import type { Ctx, Handler } from '../http/context.ts';
import { BadRequest, HttpError } from '../http/errors.ts';
import { readJson } from '../http/request.ts';
import { json } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { Ids } from '../jellyfin/ids.ts';
import { StateStore, hasPassword } from '../jellyfin/state.ts';
import { adminAuth } from '../sync/auth.ts';

type Obj = Record<string, unknown>;

const NAME_TAKEN = '用户名已存在';
const LAST_ADMIN = '至少保留一个管理员';
const NOT_FOUND = '用户不存在';

const stateOf = (ctx: Ctx): StateStore => new StateStore(ctx.deps.db, ctx.deps.now);

async function readBody(ctx: Ctx): Promise<Obj> {
  const body = await readJson(ctx.req);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('请求体格式错误');
  return body as Obj;
}

function optString(body: Obj, key: string): string | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new BadRequest(`${key} 格式错误`);
  return v;
}

function optBool(body: Obj, key: string): boolean | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new BadRequest(`${key} 格式错误`);
  return v;
}

function validName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new BadRequest('用户名不能为空');
  return trimmed;
}

async function list(ctx: Ctx): Promise<Response> {
  const users = (await stateOf(ctx).getUsers()).map(u => ({
    id: u.id, name: u.name, isAdmin: u.isAdmin, hasPassword: hasPassword(u), lastLoginAt: u.lastLoginAt,
  }));
  users.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'accent' }));
  return json({ users });
}

async function create(ctx: Ctx): Promise<Response> {
  const body = await readBody(ctx);
  const rawName = optString(body, 'name');
  if (rawName === undefined) throw new BadRequest('用户名不能为空');
  const name = validName(rawName);
  const password = optString(body, 'password');
  const isAdmin = optBool(body, 'isAdmin') ?? false;
  const state = stateOf(ctx);
  if (await state.getUserByName(name)) throw new HttpError(409, NAME_TAKEN);
  const user = await state.createUser(name, password || null, isAdmin);
  return json({ id: user.id });
}

async function update(ctx: Ctx): Promise<Response> {
  const id = Ids.parse(ctx.params.id);
  const state = stateOf(ctx);
  const user = id ? await state.getUser(id) : null;
  if (!user) throw new HttpError(404, NOT_FOUND);
  const body = await readBody(ctx);
  const rawName = optString(body, 'name');
  const password = optString(body, 'password');
  const isAdmin = optBool(body, 'isAdmin');

  const name = rawName === undefined ? undefined : validName(rawName);
  if (name !== undefined && name !== user.name) {
    const other = await state.getUserByName(name);
    if (other && other.id !== user.id) throw new HttpError(409, NAME_TAKEN);
  }
  if (isAdmin === false && user.isAdmin && (await state.adminCount()) <= 1) throw new HttpError(409, LAST_ADMIN);

  if (name !== undefined && name !== user.name) await state.setName(user.id, name);
  if (isAdmin !== undefined && isAdmin !== user.isAdmin) await state.setAdmin(user.id, isAdmin);
  if (password !== undefined) {
    await state.setPassword(user.id, password || null);
    await state.revokeTokens(user.id);
  }
  return json({});
}

async function remove(ctx: Ctx): Promise<Response> {
  const id = Ids.parse(ctx.params.id);
  const state = stateOf(ctx);
  const user = id ? await state.getUser(id) : null;
  if (!user) throw new HttpError(404, NOT_FOUND);
  if (user.isAdmin && (await state.adminCount()) <= 1) throw new HttpError(409, LAST_ADMIN);
  await state.deleteUser(user.id);
  return json({});
}

export function registerAdminUserRoutes(router: Router<Handler>): void {
  router.add('GET', '/admin/v1/users', adminAuth(list));
  router.add('POST', '/admin/v1/users', adminAuth(create));
  router.add('PUT', '/admin/v1/users/{id}', adminAuth(update));
  router.add('DELETE', '/admin/v1/users/{id}', adminAuth(remove));
}
