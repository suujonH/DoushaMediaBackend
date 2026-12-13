import type { AuthSession, ClientInfo, UserRecord } from '../env.ts';
import type { Ctx, Handler } from '../http/context.ts';
import { HttpError } from '../http/errors.ts';
import type { Query } from '../http/request.ts';
import { errorJson } from '../http/response.ts';
import type { Db } from '../db/db.ts';
import { constantTimeEqual } from '../util/crypto.ts';
import { StateStore } from './state.ts';

const TOUCH_INTERVAL_MS = 60_000;
const lastTouch = new WeakMap<Db, Map<string, number>>();

function firstNonEmpty(...values: (string | null | undefined)[]): string | null {
  for (const v of values) if (v) return v;
  return null;
}

// Parses `MediaBrowser k="v", ...` (also Emby); keys are case-insensitive (stored lower-case).
export function parseParameters(header: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!header || header.trim() === '') return result;
  const space = header.indexOf(' ');
  const scheme = space < 0 ? header : header.slice(0, space);
  if (scheme.toLowerCase() !== 'mediabrowser' && scheme.toLowerCase() !== 'emby') return result;
  const rest = space < 0 ? '' : header.slice(space + 1);
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && (rest[i] === ',' || /\s/.test(rest[i]))) i++;
    const eq = rest.indexOf('=', i);
    if (eq < 0) break;
    const key = rest.slice(i, eq).trim();
    i = eq + 1;
    let value: string;
    if (i < rest.length && rest[i] === '"') {
      let end = rest.indexOf('"', i + 1);
      if (end < 0) end = rest.length;
      value = rest.slice(i + 1, end);
      i = end + 1;
    } else {
      let end = rest.indexOf(',', i);
      if (end < 0) end = rest.length;
      value = rest.slice(i, end).trim();
      i = end;
    }
    let decoded = value;
    try { decoded = decodeURIComponent(value); } catch { /* keep raw */ }
    result.set(key.toLowerCase(), decoded);
  }
  return result;
}

export function parseClient(headers: Headers, query: Query): ClientInfo {
  let header = headers.get('authorization') ?? '';
  if (!header) header = headers.get('x-emby-authorization') ?? '';
  const values = parseParameters(header);
  let token = values.get('token') ?? null;
  if (!token) {
    token = firstNonEmpty(headers.get('x-emby-token'), headers.get('x-mediabrowser-token'),
      query.get('api_key'), query.get('ApiKey'), query.get('apikey'));
  }
  return {
    client: values.get('client') ?? null,
    device: values.get('device') ?? null,
    deviceId: values.get('deviceid') ?? null,
    version: values.get('version') ?? null,
    token,
  };
}

async function touch(ctx: Ctx, state: StateStore, token: string): Promise<void> {
  let map = lastTouch.get(ctx.deps.db);
  if (!map) { map = new Map(); lastTouch.set(ctx.deps.db, map); }
  const now = ctx.deps.now();
  const last = map.get(token);
  if (last !== undefined && now - last < TOUCH_INTERVAL_MS) return;
  map.set(token, now);
  await state.touchToken(token);
}

// Resolves (and caches on ctx) the session; null when the token is missing or unknown.
export async function authenticate(ctx: Ctx): Promise<AuthSession | null> {
  if (ctx.session) return ctx.session;
  const client = parseClient(ctx.req.headers, ctx.query);
  if (!client.token) return null;
  const state = new StateStore(ctx.deps.db, ctx.deps.now);
  let session: AuthSession | null = null;
  const apiKey = ctx.deps.secret('API_KEY');
  if (apiKey && constantTimeEqual(client.token, apiKey)) {
    const admin: UserRecord = (await state.getUsers()).find(u => u.isAdmin)
      ?? { id: '00000000000000000000000000000000', name: 'api', passwordHash: null, isAdmin: true, createdAt: 0, lastLoginAt: null, lastActivityAt: null };
    session = { user: admin, tokenRecord: null, client, accessToken: client.token };
  } else {
    const tokenRecord = await state.getToken(client.token);
    const user = tokenRecord ? await state.getUser(tokenRecord.userId) : null;
    if (tokenRecord && user) {
      session = { user, tokenRecord, client, accessToken: client.token };
      await touch(ctx, state, tokenRecord.token);
    }
  }
  ctx.session = session;
  return session;
}

// Rejects requests without a valid token with 401.
export function requireJellyfinAuth(handler: Handler): Handler {
  return async ctx => {
    if (!(await authenticate(ctx))) return errorJson(401, '未登录');
    return handler(ctx);
  };
}

export function requireAdmin(handler: Handler): Handler {
  return async ctx => {
    const session = await authenticate(ctx);
    if (!session) return errorJson(401, '未登录');
    if (!session.user.isAdmin) return errorJson(403, '需要管理员权限');
    return handler(ctx);
  };
}

// The authenticated session; only valid behind requireJellyfinAuth.
export function sessionOf(ctx: Ctx): AuthSession {
  if (!ctx.session) throw new HttpError(401, '未登录');
  return ctx.session;
}
