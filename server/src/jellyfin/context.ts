import { getCatalog } from '../catalog/cache.ts';
import type { CatalogItem } from '../catalog/models.ts';
import type { ClientInfo, TokenRecord, UserRecord } from '../env.ts';
import type { Ctx } from '../http/context.ts';
import { createStorageAccess } from '../storage/access.ts';
import { getConfig } from '../sync/config.ts';
import { sha256Hex } from '../util/crypto.ts';
import { sessionOf } from './auth.ts';
import type { SessionInfoDto, UserDto } from './dtos.ts';
import { sessionInfo, userDto, userPolicy } from './dtos.ts';
import { Ids } from './ids.ts';
import type { UserView } from './itemMapper.ts';
import { fromMs } from './itemMapper.ts';
import { StateStore, hasPassword } from './state.ts';

export const SERVER_VERSION = '12.4.0';

const EMPTY_ID = '0'.repeat(32);

/** The user a request acts for: the session user, or the user in the route/query when an admin asks for someone else. */
export function effectiveUserId(ctx: Ctx, routeUserId: string | null = null): string {
  const session = sessionOf(ctx);
  const requested = Ids.parse(routeUserId) ?? Ids.parse(ctx.query.get('userId'));
  return requested !== null && requested !== EMPTY_ID && session.user.isAdmin ? requested : session.user.id;
}

export async function view(ctx: Ctx, routeUserId: string | null = null): Promise<UserView> {
  const userId = effectiveUserId(ctx, routeUserId);
  const state = new StateStore(ctx.deps.db, ctx.deps.now);
  const [catalog, config, data, serverId] = await Promise.all([
    getCatalog(ctx.deps),
    getConfig(ctx.deps.db, ctx.deps.now()),
    state.getUserData(userId),
    state.getServerId(),
  ]);
  return { catalog, userId, data, serverId, access: createStorageAccess(ctx.deps, config, ctx.url.origin) };
}

export function toUserDto(user: UserRecord, serverId: string, serverName: string): UserDto {
  return userDto({
    Name: user.name,
    ServerId: serverId,
    ServerName: serverName,
    Id: user.id,
    HasPassword: hasPassword(user),
    HasConfiguredPassword: hasPassword(user),
    HasConfiguredEasyPassword: false,
    EnableAutoLogin: false,
    LastLoginDate: user.lastLoginAt !== null ? fromMs(user.lastLoginAt) : null,
    LastActivityDate: user.lastActivityAt !== null ? fromMs(user.lastActivityAt) : null,
    Policy: userPolicy({ IsAdministrator: user.isAdmin }),
  });
}

export async function toSessionDto(token: TokenRecord | null, user: UserRecord, client: ClientInfo, serverId: string, now: number): Promise<SessionInfoDto> {
  const seen = fromMs(token?.lastSeenAt ?? now);
  return sessionInfo({
    Id: token === null ? EMPTY_ID : (await sha256Hex(token.token)).slice(0, 32),
    UserId: user.id,
    UserName: user.name,
    Client: token?.client ?? client.client,
    DeviceName: token?.deviceName ?? client.device,
    DeviceId: token?.deviceId ?? client.deviceId,
    ApplicationVersion: token?.appVersion ?? client.version,
    LastActivityDate: seen,
    LastPlaybackCheckIn: seen,
    ServerId: serverId,
  });
}

/** Resolves a catalog item (N or D format id) visible through the Jellyfin API. */
export function findItem(v: UserView, id: string | null | undefined): CatalogItem | null {
  const n = Ids.parse(id);
  return n === null ? null : v.catalog.items.get(Ids.dashed(n)) ?? null;
}
