import type { Ctx, Handler } from '../http/context.ts';
import { empty, jellyfinJson } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { parseClient, requireJellyfinAuth, sessionOf } from './auth.ts';
import { toSessionDto, toUserDto } from './context.ts';
import type { AuthenticationResult } from './dtos.ts';
import { Ids } from './ids.ts';
import { StateStore, verifyPassword } from './state.ts';
import { emptyNotFound, jsonBody, jsonStr } from './system.ts';

const status = (code: number): Response => new Response(null, { status: code });

async function authenticateByName(ctx: Ctx): Promise<Response> {
  const state = new StateStore(ctx.deps.db, ctx.deps.now);
  const body = await jsonBody(ctx);
  const name = jsonStr(body, 'Username');
  const password = jsonStr(body, 'Pw') ?? jsonStr(body, 'Password');
  let user = name ? await state.getUserByName(name.trim()) : null;
  if (user === null || !(await verifyPassword(user, password))) return status(401);

  const client = parseClient(ctx.req.headers, ctx.query);
  const token = await state.createToken(user.id, client.deviceId, client.device, client.client, client.version);
  user = (await state.getUser(user.id))!;
  const serverId = await state.getServerId();
  const result: AuthenticationResult = {
    User: toUserDto(user, serverId, ctx.deps.serverName),
    SessionInfo: await toSessionDto(token, user, client, serverId, ctx.deps.now()),
    AccessToken: token.token,
    ServerId: serverId,
  };
  return jellyfinJson(result);
}

// Change a password (new and old route forms).
async function changePassword(ctx: Ctx, routeUserId: string | null): Promise<Response> {
  const state = new StateStore(ctx.deps.db, ctx.deps.now);
  const session = sessionOf(ctx);
  const targetId = Ids.parse(routeUserId) ?? session.user.id;
  if (targetId !== session.user.id && !session.user.isAdmin) return status(403);
  const target = await state.getUser(targetId);
  if (target === null) return emptyNotFound();

  const body = await jsonBody(ctx);
  const current = jsonStr(body, 'CurrentPw') ?? jsonStr(body, 'CurrentPassword');
  const next = jsonStr(body, 'NewPw');
  if (!session.user.isAdmin && !(await verifyPassword(target, current))) return status(403);
  await state.setPassword(targetId, next);
  return empty(204);
}

export function registerUserRoutes(router: Router<Handler>): void {
  router.add('POST', '/users/authenticatebyname', authenticateByName);

  router.add('GET', '/users/public', async ctx => {
    const state = new StateStore(ctx.deps.db, ctx.deps.now);
    const [users, serverId] = await Promise.all([state.getUsers(), state.getServerId()]);
    return jellyfinJson(users.map(u => toUserDto(u, serverId, ctx.deps.serverName)));
  });

  router.add('GET', '/users/me', requireJellyfinAuth(async ctx => {
    const serverId = await new StateStore(ctx.deps.db, ctx.deps.now).getServerId();
    return jellyfinJson(toUserDto(sessionOf(ctx).user, serverId, ctx.deps.serverName));
  }));

  router.add('GET', '/users', requireJellyfinAuth(async ctx => {
    const state = new StateStore(ctx.deps.db, ctx.deps.now);
    const session = sessionOf(ctx);
    const serverId = await state.getServerId();
    const list = session.user.isAdmin ? await state.getUsers() : [session.user];
    return jellyfinJson(list.map(u => toUserDto(u, serverId, ctx.deps.serverName)));
  }));

  router.add('GET', '/users/{userId}', requireJellyfinAuth(async ctx => {
    const state = new StateStore(ctx.deps.db, ctx.deps.now);
    const session = sessionOf(ctx);
    const id = Ids.parse(ctx.params.userId);
    if (id === null || (id !== session.user.id && !session.user.isAdmin)) return emptyNotFound();
    const user = await state.getUser(id);
    if (user === null) return emptyNotFound();
    return jellyfinJson(toUserDto(user, await state.getServerId(), ctx.deps.serverName));
  }));

  router.add('POST', '/users/password', requireJellyfinAuth(ctx => changePassword(ctx, null)));
  router.add('POST', '/users/{userId}/password', requireJellyfinAuth(ctx => changePassword(ctx, ctx.params.userId)));

  // Users have no images; clients fall back to initials.
  router.add('GET', '/users/{userId}/images/{type}', emptyNotFound);
  router.add('GET', '/userimage', emptyNotFound);

  router.add('POST', '/sessions/logout', requireJellyfinAuth(async ctx => {
    const session = sessionOf(ctx);
    if (session.tokenRecord) await new StateStore(ctx.deps.db, ctx.deps.now).deleteToken(session.tokenRecord.token);
    return empty(204);
  }));

  router.add('GET', '/sessions', requireJellyfinAuth(async ctx => {
    const state = new StateStore(ctx.deps.db, ctx.deps.now);
    const session = sessionOf(ctx);
    const [users, tokens, serverId] = await Promise.all([
      state.getUsers(), state.getTokens(session.user.isAdmin ? null : session.user.id), state.getServerId()]);
    const byId = new Map(users.map(u => [u.id, u]));
    const now = ctx.deps.now();
    const list = [];
    for (const t of tokens) {
      const user = byId.get(t.userId);
      if (user) list.push(await toSessionDto(t, user, session.client, serverId, now));
    }
    return jellyfinJson(list);
  }));

  router.add('POST', '/sessions/capabilities', requireJellyfinAuth(() => empty(204)));
  router.add('POST', '/sessions/capabilities/full', requireJellyfinAuth(() => empty(204)));
}
