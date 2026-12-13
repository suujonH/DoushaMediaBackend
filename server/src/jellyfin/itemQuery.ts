import type { CatalogItem } from '../catalog/models.ts';
import { descendants, effectiveSortName, isFolder } from '../catalog/models.ts';
import type { Query } from '../http/request.ts';
import type { BaseItemDto, QueryResult } from './dtos.ts';
import { Ids } from './ids.ts';
import type { UserView } from './itemMapper.ts';
import { dataOf, isFavorite, isPlayed, isResumable, itemDto, libraryDto, mediaTypeOf } from './itemMapper.ts';

// ---- Helpers for Jellyfin-style query strings (comma lists, repeated keys, case-insensitive names) ----

export function qGet(q: Query, name: string): string | null {
  const v = q.getAll(name).join(',');
  return v === '' ? null : v;
}

export function qList(q: Query, name: string, separator = ','): string[] {
  return q.getAll(name).flatMap(v => v.split(separator)).map(s => s.trim()).filter(s => s !== '');
}

export function qBool(q: Query, name: string): boolean | null {
  const s = qGet(q, name)?.trim().toLowerCase();
  return s === 'true' ? true : s === 'false' ? false : null;
}

export function qInt(q: Query, name: string): number | null {
  const s = qGet(q, name)?.trim();
  return s !== undefined && /^[+-]?\d+$/.test(s) && Math.abs(Number(s)) <= 2_147_483_647 ? Number(s) : null;
}

export function qLong(q: Query, name: string): number | null {
  const s = qGet(q, name)?.trim();
  return s !== undefined && /^[+-]?\d+$/.test(s) ? Number(s) : null;
}

/** Lower-cased `Fields` set; empty when none were given (like C#, an empty set requests no optional fields). */
export function qFields(q: Query): Set<string> {
  return new Set(qList(q, 'Fields').map(f => f.toLowerCase()));
}

export function page<T>(all: readonly T[], q: Query): QueryResult<T> {
  const start = Math.max(0, qInt(q, 'StartIndex') ?? 0);
  const limit = qInt(q, 'Limit');
  let items = all.slice(start);
  if (limit !== null && limit >= 0) items = items.slice(0, limit);
  return { Items: items, TotalRecordCount: all.length, StartIndex: start };
}

const lower = (s: string): string => s.toLocaleLowerCase();
const compareNames = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'accent' });

function* withDescendants(items: Iterable<CatalogItem>): Generator<CatalogItem> {
  for (const r of items) {
    yield r;
    yield* descendants(r);
  }
}

/** Implements the subset of GET /Items filtering and sorting that clients use for browsing. */
export function runItemQuery(view: UserView, q: Query): QueryResult<BaseItemDto> {
  const catalog = view.catalog;
  const fields = qFields(q);
  const ids = qList(q, 'Ids').map(Ids.parse).filter((i): i is string => i !== null);
  const parentId = Ids.parse(qGet(q, 'ParentId'));
  const recursive = qBool(q, 'Recursive') ?? false;

  // Without a parent and not recursive, the user root lists the libraries.
  if (ids.length === 0 && parentId === null && !recursive) {
    return page(catalog.libraries.map(l => libraryDto(l, view)), q);
  }

  let source: Iterable<CatalogItem>;
  if (ids.length > 0) {
    const libs = ids.filter(i => catalog.libraryById.has(Ids.dashed(i)));
    if (libs.length === ids.length) {
      return page(libs.map(i => libraryDto(catalog.libraryById.get(Ids.dashed(i))!, view)), q);
    }
    source = ids.map(i => catalog.items.get(Ids.dashed(i))).filter((i): i is CatalogItem => i !== undefined);
  } else if (parentId !== null && catalog.libraryById.has(Ids.dashed(parentId))) {
    const lib = catalog.libraryById.get(Ids.dashed(parentId))!;
    source = recursive ? withDescendants(lib.rootItems) : lib.rootItems;
  } else if (parentId !== null) {
    const parent = catalog.items.get(Ids.dashed(parentId));
    if (!parent) return { Items: [], TotalRecordCount: 0, StartIndex: 0 };
    source = recursive ? descendants(parent) : parent.children;
  } else {
    source = catalog.libraries.flatMap(l => [...withDescendants(l.rootItems)]);
  }

  const visible = [...source].filter(i => !i.hiddenFromJellyfin);
  const items = filterItems(visible, view, q);
  const sorted = sortItems(items, view, qList(q, 'SortBy'), qList(q, 'SortOrder'));
  const result = page(sorted, q);
  return {
    Items: result.Items.map(i => itemDto(i, view, fields)),
    TotalRecordCount: result.TotalRecordCount,
    StartIndex: result.StartIndex,
  };
}

export function filterItems(items: Iterable<CatalogItem>, view: UserView, q: Query): CatalogItem[] {
  const ci = (list: string[]): Set<string> => new Set(list.map(lower));
  const include = ci(qList(q, 'IncludeItemTypes'));
  const exclude = ci(qList(q, 'ExcludeItemTypes'));
  const mediaTypes = ci(qList(q, 'MediaTypes'));
  const filters = ci(qList(q, 'Filters'));
  const genres = ci(qList(q, 'Genres', '|'));
  const years = new Set(qList(q, 'Years').map(y => (/^[+-]?\d+$/.test(y) ? Number(y) : -1)));
  const search = qGet(q, 'SearchTerm')?.trim();
  let favorite = qBool(q, 'IsFavorite');
  let played = qBool(q, 'IsPlayed');
  let folder = qBool(q, 'IsFolder');
  const nameStarts = qGet(q, 'NameStartsWith');
  const nameStartsOrGreater = qGet(q, 'NameStartsWithOrGreater');
  const nameLessThan = qGet(q, 'NameLessThan');
  const seriesFilter = new Set([...qList(q, 'SeriesId'), ...qList(q, 'SeriesIds')].map(Ids.parse).filter((i): i is string => i !== null));

  if (filters.has('isfavorite') || filters.has('isfavoriteorlikes')) favorite = true;
  if (filters.has('isplayed')) played = true;
  else if (filters.has('isunplayed')) played = false;
  if (filters.has('isfolder')) folder = true;
  else if (filters.has('isnotfolder')) folder = false;
  const resumable = filters.has('isresumable');

  const result: CatalogItem[] = [];
  for (const item of items) {
    if (include.size > 0 && !include.has(lower(item.jellyfinType))) continue;
    if (exclude.has(lower(item.jellyfinType))) continue;
    if (mediaTypes.size > 0) {
      const mt = mediaTypeOf(item);
      if (mt === null || !mediaTypes.has(lower(mt))) continue;
    }
    if (folder !== null && isFolder(item) !== folder) continue;
    if (genres.size > 0 && !item.genres.some(g => genres.has(lower(g)))) continue;
    if (years.size > 0 && !(item.year !== null && years.has(item.year))) continue;
    if (seriesFilter.size > 0 && !(item.series && seriesFilter.has(Ids.n(item.series.id)))) continue;
    if (search) {
      const s = lower(search);
      if (!lower(item.name).includes(s) && !(item.sortName !== null && lower(item.sortName).includes(s))) continue;
    }
    const sortName = effectiveSortName(item);
    if (nameStarts !== null && !lower(sortName).startsWith(lower(nameStarts))) continue;
    if (nameStartsOrGreater !== null && compareNames(sortName, nameStartsOrGreater) < 0) continue;
    if (nameLessThan !== null && compareNames(sortName, nameLessThan) >= 0) continue;
    if (favorite !== null && isFavorite(view, item) !== favorite) continue;
    if (played !== null && isPlayed(view, item) !== played) continue;
    if (resumable && !isResumable(view, item)) continue;
    result.push(item);
  }
  return result;
}

type Compare = (a: CatalogItem, b: CatalogItem) => number;

const num = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);
const bool = (a: boolean, b: boolean): number => num(a ? 1 : 0, b ? 1 : 0);

function yearStart(year: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, 0, 1);
  return d.getTime();
}

function comparerFor(key: string, view: UserView): Compare {
  switch (key.toLowerCase()) {
    case 'sortname': case 'name':
      return (a, b) => compareNames(effectiveSortName(a), effectiveSortName(b));
    case 'datecreated':
      return (a, b) => num(a.dateCreated, b.dateCreated);
    case 'premieredate': {
      const premiere = (i: CatalogItem): number => i.premiereDate ?? (i.year !== null ? yearStart(i.year) : Number.MIN_SAFE_INTEGER);
      return (a, b) => num(premiere(a), premiere(b));
    }
    case 'productionyear':
      return (a, b) => num(a.year ?? -2_147_483_648, b.year ?? -2_147_483_648);
    case 'communityrating': case 'criticrating':
      return (a, b) => num(a.communityRating ?? -1, b.communityRating ?? -1);
    case 'runtime':
      return (a, b) => num(a.media?.durationMs ?? 0, b.media?.durationMs ?? 0);
    case 'dateplayed': case 'datelastplayed':
      return (a, b) => num(dataOf(view, a)?.lastPlayedAt ?? 0, dataOf(view, b)?.lastPlayedAt ?? 0);
    case 'playcount':
      return (a, b) => num(dataOf(view, a)?.playCount ?? 0, dataOf(view, b)?.playCount ?? 0);
    case 'isfavoriteorliked':
      return (a, b) => bool(isFavorite(view, a), isFavorite(view, b));
    case 'isplayed': case 'isunplayed':
      return (a, b) => bool(isPlayed(view, a), isPlayed(view, b));
    case 'isfolder':
      return (a, b) => bool(isFolder(a), isFolder(b));
    case 'indexnumber':
      return (a, b) => num(a.indexNumber ?? 0, b.indexNumber ?? 0);
    case 'parentindexnumber':
      return (a, b) => num(a.parentIndexNumber ?? 0, b.parentIndexNumber ?? 0);
    case 'seriessortname':
      return (a, b) => compareNames(a.series ? effectiveSortName(a.series) : effectiveSortName(a), b.series ? effectiveSortName(b.series) : effectiveSortName(b));
    case 'datelastcontentadded': {
      const latest = (i: CatalogItem): number => (isFolder(i) ? Math.max(i.dateCreated, ...[...descendants(i)].map(d => d.dateCreated)) : i.dateCreated);
      return (a, b) => num(latest(a), latest(b));
    }
    case 'random': {
      const keys = new Map<CatalogItem, number>();
      const rnd = (i: CatalogItem): number => {
        let v = keys.get(i);
        if (v === undefined) { v = Math.random(); keys.set(i, v); }
        return v;
      };
      return (a, b) => num(rnd(a), rnd(b));
    }
    // "Default" and unknown keys: the catalog's own order.
    default:
      return (a, b) => num(a.treeOrder, b.treeOrder);
  }
}

export function sortItems(items: CatalogItem[], view: UserView, sortBy: string[], sortOrder: string[]): CatalogItem[] {
  const keys = sortBy.length === 0 ? ['Default'] : sortBy;
  const comparers = keys.map((key, i) => {
    const order = sortOrder.length === 0 ? 'Ascending' : sortOrder[Math.min(i, sortOrder.length - 1)]!;
    const cmp = comparerFor(key, view);
    return order.toLowerCase().startsWith('desc') ? (a: CatalogItem, b: CatalogItem) => cmp(b, a) : cmp;
  });
  // Stable tie-break by name.
  comparers.push((a, b) => compareNames(effectiveSortName(a), effectiveSortName(b)));
  return [...items].sort((a, b) => {
    for (const c of comparers) {
      const r = c(a, b);
      if (r !== 0) return r;
    }
    return 0;
  });
}
