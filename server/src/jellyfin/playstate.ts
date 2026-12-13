import type { CatalogItem } from '../catalog/models.ts';
import { isFolder, runTimeTicks } from '../catalog/models.ts';
import type { Ctx, Handler } from '../http/context.ts';
import { empty, jellyfinJson } from '../http/response.ts';
import type { Router } from '../http/router.ts';
import { requireJellyfinAuth } from './auth.ts';
import { effectiveUserId, findItem, view } from './context.ts';
import { Ids } from './ids.ts';
import { playableDescendants, userData } from './itemMapper.ts';
import { StateStore } from './state.ts';
import { emptyNotFound, jsonBody, jsonBool, jsonLong, jsonStr } from './system.ts';

// Same thresholds as Jellyfin's defaults (MinResumePct / MaxResumePct).
const MIN_RESUME_PCT = 0.05;
const MAX_RESUME_PCT = 0.90;

type Report = 'start' | 'progress' | 'stop';

const stateOf = (ctx: Ctx): StateStore => new StateStore(ctx.deps.db, ctx.deps.now);

function queryLong(ctx: Ctx, name: string): number | null {
  const s = ctx.query.get(name);
  return s && /^\s*[+-]?\d+\s*$/.test(s) ? Number(s) : null;
}

function parseDate(text: string | null): number | null {
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
}

async function record(ctx: Ctx, itemId: string | null, positionTicks: number | null, report: Report): Promise<void> {
  const v = await view(ctx);
  const item = findItem(v, itemId);
  if (!item?.media) return;
  const media = item.media;
  const now = ctx.deps.now();
  await stateOf(ctx).updateUserData(v.userId, [Ids.n(item.id)], data => {
    data.lastPlayedAt = now;
    if (positionTicks === null || report === 'start') return;
    const total = media.durationMs > 0 ? runTimeTicks(media) : 0;
    const pct = total > 0 ? positionTicks / total : 0;
    if (report === 'stop') {
      if (pct >= MAX_RESUME_PCT) {
        data.played = true;
        data.playCount++;
        data.playbackPositionTicks = 0;
      } else {
        data.playbackPositionTicks = pct < MIN_RESUME_PCT ? 0 : positionTicks;
      }
    } else {
      data.playbackPositionTicks = positionTicks;
    }
  });
}

const fromBody = (report: Report): Handler => async ctx => {
  const body = await jsonBody(ctx);
  await record(ctx, jsonStr(body, 'ItemId'), jsonLong(body, 'PositionTicks'), report);
  return empty(204);
};

const fromQuery = (report: Report): Handler => async ctx => {
  await record(ctx, ctx.params.itemId, queryLong(ctx, 'PositionTicks'), report);
  return empty(204);
};

// A folder acts on itself and everything playable below it.
function targets(item: CatalogItem): string[] {
  return isFolder(item) ? [Ids.n(item.id), ...playableDescendants(item).map(d => Ids.n(d.id))] : [Ids.n(item.id)];
}

const setPlayed = (played: boolean, withUser: boolean): Handler => async ctx => {
  const userId = withUser ? ctx.params.userId : null;
  const v = await view(ctx, userId);
  const item = findItem(v, ctx.params.itemId);
  if (!item) return emptyNotFound();
  const datePlayed = parseDate(ctx.query.get('DatePlayed')) ?? ctx.deps.now();
  await stateOf(ctx).updateUserData(v.userId, targets(item), data => {
    if (played && !data.played) {
      data.playCount++;
      data.lastPlayedAt = datePlayed;
    }
    data.played = played;
    data.playbackPositionTicks = 0;
  });
  return jellyfinJson(userData(item, await view(ctx, userId)));
};

const setFavorite = (favorite: boolean, withUser: boolean): Handler => async ctx => {
  const userId = withUser ? ctx.params.userId : null;
  const v = await view(ctx, userId);
  const item = findItem(v, ctx.params.itemId);
  if (!item) return emptyNotFound();
  await stateOf(ctx).updateUserData(v.userId, [Ids.n(item.id)], data => { data.isFavorite = favorite; });
  return jellyfinJson(userData(item, await view(ctx, userId)));
};

const getUserData = (withUser: boolean): Handler => async ctx => {
  const v = await view(ctx, withUser ? ctx.params.userId : null);
  const item = findItem(v, ctx.params.itemId);
  return item ? jellyfinJson(userData(item, v)) : emptyNotFound();
};

const updateUserData = (withUser: boolean): Handler => async ctx => {
  const userId = withUser ? ctx.params.userId : null;
  const v = await view(ctx, userId);
  const item = findItem(v, ctx.params.itemId);
  if (!item) return emptyNotFound();

  const body = await jsonBody(ctx);
  const played = jsonBool(body, 'Played');
  const favorite = jsonBool(body, 'IsFavorite');
  const position = jsonLong(body, 'PlaybackPositionTicks');
  const playCount = jsonLong(body, 'PlayCount');
  const lastPlayed = parseDate(jsonStr(body, 'LastPlayedDate'));
  const self = Ids.n(item.id);

  await stateOf(ctx).updateUserData(v.userId, played === null ? [self] : targets(item), data => {
    if (data.itemId === self) {
      data.isFavorite = favorite ?? data.isFavorite;
      data.playbackPositionTicks = position ?? data.playbackPositionTicks;
      data.playCount = playCount ?? data.playCount;
      data.lastPlayedAt = lastPlayed ?? data.lastPlayedAt;
    }
    if (played !== null) data.played = played;
  });
  return jellyfinJson(userData(item, await view(ctx, userId)));
};

// Clients post camelCase or PascalCase; store PascalCase so the GET answers like Jellyfin.
function pascalCaseTopLevel(root: unknown): string {
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return '{}';
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(root)) out[key.length === 0 ? key : key[0]!.toUpperCase() + key.slice(1)] = value;
  return JSON.stringify(out);
}

const getDisplayPreferences: Handler = async ctx => {
  const prefId = ctx.params.prefId;
  const client = ctx.query.get('client') ?? '';
  const saved = await stateOf(ctx).getDisplayPreferences(effectiveUserId(ctx), prefId, client);

  // Defaults first, then whatever the client saved, so every field the SDKs require is present.
  const result: Record<string, unknown> = {
    Id: prefId,
    SortBy: 'SortName',
    RememberIndexing: false,
    PrimaryImageHeight: 250,
    PrimaryImageWidth: 250,
    CustomPrefs: {},
    ScrollDirection: 'Horizontal',
    ShowBackdrop: true,
    RememberSorting: false,
    SortOrder: 'Ascending',
    ShowSidebar: false,
    Client: client,
  };
  if (saved !== null) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(saved); } catch { /* ignore a corrupt row */ }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) if (value !== null) result[key] = value;
    }
  }
  return new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } });
};

const setDisplayPreferences: Handler = async ctx => {
  const body = await jsonBody(ctx);
  await stateOf(ctx).setDisplayPreferences(effectiveUserId(ctx), ctx.params.prefId, ctx.query.get('client') ?? '', pascalCaseTopLevel(body));
  return empty(204);
};

export function registerPlaystateRoutes(router: Router<Handler>): void {
  const auth = requireJellyfinAuth;
  router.add('POST', '/sessions/playing', auth(fromBody('start')));
  router.add('POST', '/sessions/playing/progress', auth(fromBody('progress')));
  router.add('POST', '/sessions/playing/stopped', auth(fromBody('stop')));
  router.add('POST', '/sessions/playing/ping', auth(() => empty(204)));

  for (const prefix of ['', '/users/{userId}']) {
    router.add('POST', `${prefix}/playingitems/{itemId}`, auth(fromQuery('start')));
    router.add('POST', `${prefix}/playingitems/{itemId}/progress`, auth(fromQuery('progress')));
    router.add('DELETE', `${prefix}/playingitems/{itemId}`, auth(fromQuery('stop')));
  }

  router.add('POST', '/userplayeditems/{itemId}', auth(setPlayed(true, false)));
  router.add('DELETE', '/userplayeditems/{itemId}', auth(setPlayed(false, false)));
  router.add('POST', '/users/{userId}/playeditems/{itemId}', auth(setPlayed(true, true)));
  router.add('DELETE', '/users/{userId}/playeditems/{itemId}', auth(setPlayed(false, true)));

  router.add('POST', '/userfavoriteitems/{itemId}', auth(setFavorite(true, false)));
  router.add('DELETE', '/userfavoriteitems/{itemId}', auth(setFavorite(false, false)));
  router.add('POST', '/users/{userId}/favoriteitems/{itemId}', auth(setFavorite(true, true)));
  router.add('DELETE', '/users/{userId}/favoriteitems/{itemId}', auth(setFavorite(false, true)));

  router.add('GET', '/useritems/{itemId}/userdata', auth(getUserData(false)));
  router.add('GET', '/users/{userId}/items/{itemId}/userdata', auth(getUserData(true)));
  router.add('POST', '/useritems/{itemId}/userdata', auth(updateUserData(false)));
  router.add('POST', '/users/{userId}/items/{itemId}/userdata', auth(updateUserData(true)));
  router.add('POST', '/useritems/{itemId}/rating', auth(getUserData(false)));
  router.add('DELETE', '/useritems/{itemId}/rating', auth(getUserData(false)));

  router.add('GET', '/displaypreferences/{prefId}', auth(getDisplayPreferences));
  router.add('POST', '/displaypreferences/{prefId}', auth(setDisplayPreferences));
}
