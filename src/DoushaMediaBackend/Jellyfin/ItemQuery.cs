using System.Globalization;
using DoushaMediaBackend.Catalog;

namespace DoushaMediaBackend.Jellyfin;

/// <summary>Helpers for Jellyfin-style query strings (comma lists, repeated keys, case-insensitive names).</summary>
public static class Q
{
    public static string? Get(IQueryCollection q, string name) =>
        q.TryGetValue(name, out var v) && !string.IsNullOrEmpty(v.ToString()) ? v.ToString() : null;

    public static List<string> List(IQueryCollection q, string name, char separator = ',') =>
        q.TryGetValue(name, out var values)
            ? values.SelectMany(v => (v ?? "").Split(separator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)).ToList()
            : [];

    public static bool? Bool(IQueryCollection q, string name) =>
        Get(q, name) is { } s && bool.TryParse(s, out var b) ? b : null;

    public static int? Int(IQueryCollection q, string name) =>
        Get(q, name) is { } s && int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i) ? i : null;

    public static long? Long(IQueryCollection q, string name) =>
        Get(q, name) is { } s && long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i) ? i : null;

    public static HashSet<string>? Fields(IQueryCollection q)
    {
        var list = List(q, "Fields");
        return list.Count == 0 ? [] : new HashSet<string>(list, StringComparer.OrdinalIgnoreCase);
    }

    public static QueryResult<T> Page<T>(IReadOnlyList<T> all, IQueryCollection q)
    {
        var start = Math.Max(0, Int(q, "StartIndex") ?? 0);
        var limit = Int(q, "Limit");
        var page = all.Skip(start);
        if (limit is >= 0)
        {
            page = page.Take(limit.Value);
        }

        return new QueryResult<T> { Items = page.ToList(), TotalRecordCount = all.Count, StartIndex = start };
    }
}

/// <summary>Implements the subset of GET /Items filtering and sorting that clients use for browsing.</summary>
public static class ItemQuery
{
    public static QueryResult<BaseItemDto> Run(UserView view, IQueryCollection q)
    {
        var catalog = view.Catalog;
        var fields = Q.Fields(q);
        var ids = Q.List(q, "Ids").Select(Ids.Parse).OfType<Guid>().ToList();
        var parentId = Ids.Parse(Q.Get(q, "ParentId"));
        var recursive = Q.Bool(q, "Recursive") ?? false;

        // Without a parent and not recursive, the user root lists the libraries.
        if (ids.Count == 0 && parentId is null && !recursive)
        {
            var libs = catalog.Libraries.Select(l => ItemMapper.Library(l, view)).ToList();
            return Q.Page(libs, q);
        }

        IEnumerable<CatalogItem> source;
        if (ids.Count > 0)
        {
            var libs = ids.Where(catalog.LibraryById.ContainsKey).Select(i => ItemMapper.Library(catalog.LibraryById[i], view)).ToList();
            if (libs.Count == ids.Count)
            {
                return Q.Page(libs, q);
            }

            source = ids.Select(i => catalog.Items.GetValueOrDefault(i)).OfType<CatalogItem>();
        }
        else if (parentId is { } pid && catalog.LibraryById.TryGetValue(pid, out var lib))
        {
            source = recursive
                ? lib.RootItems.SelectMany(r => new[] { r }.Concat(r.Descendants()))
                : lib.RootItems;
        }
        else if (parentId is { } pid2)
        {
            if (!catalog.Items.TryGetValue(pid2, out var parent))
            {
                return new QueryResult<BaseItemDto> { Items = [], TotalRecordCount = 0, StartIndex = 0 };
            }

            source = recursive ? parent.Descendants() : parent.Children;
        }
        else
        {
            source = catalog.Libraries.SelectMany(l => l.RootItems.SelectMany(r => new[] { r }.Concat(r.Descendants())));
        }

        var items = Filter(source.Where(i => !i.HiddenFromJellyfin), view, q).ToList();
        var sorted = Sort(items, view, Q.List(q, "SortBy"), Q.List(q, "SortOrder"));
        var page = Q.Page(sorted, q);
        return new QueryResult<BaseItemDto>
        {
            Items = page.Items.Select(i => ItemMapper.Item(i, view, fields)).ToList(),
            TotalRecordCount = page.TotalRecordCount,
            StartIndex = page.StartIndex,
        };
    }

    public static IEnumerable<CatalogItem> Filter(IEnumerable<CatalogItem> items, UserView view, IQueryCollection q)
    {
        var include = Q.List(q, "IncludeItemTypes").ToHashSet(StringComparer.OrdinalIgnoreCase);
        var exclude = Q.List(q, "ExcludeItemTypes").ToHashSet(StringComparer.OrdinalIgnoreCase);
        var mediaTypes = Q.List(q, "MediaTypes").ToHashSet(StringComparer.OrdinalIgnoreCase);
        var filters = Q.List(q, "Filters").ToHashSet(StringComparer.OrdinalIgnoreCase);
        var genres = Q.List(q, "Genres", '|').ToHashSet(StringComparer.OrdinalIgnoreCase);
        var years = Q.List(q, "Years").Select(y => int.TryParse(y, CultureInfo.InvariantCulture, out var v) ? v : -1).ToHashSet();
        var search = Q.Get(q, "SearchTerm")?.Trim();
        var isFavorite = Q.Bool(q, "IsFavorite");
        var isPlayed = Q.Bool(q, "IsPlayed");
        var isFolder = Q.Bool(q, "IsFolder");
        var nameStarts = Q.Get(q, "NameStartsWith");
        var nameStartsOrGreater = Q.Get(q, "NameStartsWithOrGreater");
        var nameLessThan = Q.Get(q, "NameLessThan");
        var seriesFilter = Q.List(q, "SeriesId").Concat(Q.List(q, "SeriesIds")).Select(Ids.Parse).OfType<Guid>().ToHashSet();

        if (filters.Contains("IsFavorite") || filters.Contains("IsFavoriteOrLikes"))
        {
            isFavorite = true;
        }

        if (filters.Contains("IsPlayed"))
        {
            isPlayed = true;
        }
        else if (filters.Contains("IsUnplayed"))
        {
            isPlayed = false;
        }

        if (filters.Contains("IsFolder"))
        {
            isFolder = true;
        }
        else if (filters.Contains("IsNotFolder"))
        {
            isFolder = false;
        }

        var resumable = filters.Contains("IsResumable");

        foreach (var item in items)
        {
            if (include.Count > 0 && !include.Contains(item.JellyfinType))
            {
                continue;
            }

            if (exclude.Contains(item.JellyfinType))
            {
                continue;
            }

            if (mediaTypes.Count > 0 && (ItemMapper.MediaTypeOf(item) is not { } mt || !mediaTypes.Contains(mt)))
            {
                continue;
            }

            if (isFolder is { } f && item.IsFolder != f)
            {
                continue;
            }

            if (genres.Count > 0 && !item.Genres.Any(genres.Contains))
            {
                continue;
            }

            if (years.Count > 0 && !(item.Year is { } y && years.Contains(y)))
            {
                continue;
            }

            if (seriesFilter.Count > 0 && !(item.Series is { } s && seriesFilter.Contains(s.Id)))
            {
                continue;
            }

            if (!string.IsNullOrEmpty(search)
                && !item.Name.Contains(search, StringComparison.CurrentCultureIgnoreCase)
                && !(item.SortName?.Contains(search, StringComparison.CurrentCultureIgnoreCase) ?? false))
            {
                continue;
            }

            if (nameStarts is not null && !item.EffectiveSortName.StartsWith(nameStarts, StringComparison.CurrentCultureIgnoreCase))
            {
                continue;
            }

            if (nameStartsOrGreater is not null && string.Compare(item.EffectiveSortName, nameStartsOrGreater, StringComparison.CurrentCultureIgnoreCase) < 0)
            {
                continue;
            }

            if (nameLessThan is not null && string.Compare(item.EffectiveSortName, nameLessThan, StringComparison.CurrentCultureIgnoreCase) >= 0)
            {
                continue;
            }

            if (isFavorite is { } fav && view.IsFavorite(item) != fav)
            {
                continue;
            }

            if (isPlayed is { } played && view.IsPlayed(item) != played)
            {
                continue;
            }

            if (resumable && !view.IsResumable(item))
            {
                continue;
            }

            yield return item;
        }
    }

    public static List<CatalogItem> Sort(List<CatalogItem> items, UserView view, List<string> sortBy, List<string> sortOrder)
    {
        if (sortBy.Count == 0)
        {
            sortBy = ["Default"];
        }

        IOrderedEnumerable<CatalogItem>? ordered = null;
        for (var i = 0; i < sortBy.Count; i++)
        {
            var order = sortOrder.Count == 0 ? "Ascending" : sortOrder[Math.Min(i, sortOrder.Count - 1)];
            var descending = order.StartsWith("Desc", StringComparison.OrdinalIgnoreCase);
            ordered = Apply(ordered, items, sortBy[i], descending, view);
        }

        // Stable tie-break by name.
        ordered = ordered!.ThenBy(i => i.EffectiveSortName, StringComparer.CurrentCultureIgnoreCase);
        return ordered.ToList();
    }

    private static IOrderedEnumerable<CatalogItem> Apply(IOrderedEnumerable<CatalogItem>? ordered, List<CatalogItem> items, string key, bool desc, UserView view)
    {
        IOrderedEnumerable<CatalogItem> By<TKey>(Func<CatalogItem, TKey> selector, IComparer<TKey>? comparer = null) =>
            ordered is null
                ? (desc ? items.OrderByDescending(selector, comparer) : items.OrderBy(selector, comparer))
                : (desc ? ordered.ThenByDescending(selector, comparer) : ordered.ThenBy(selector, comparer));

        var names = StringComparer.CurrentCultureIgnoreCase;
        return key.ToLowerInvariant() switch
        {
            "sortname" or "name" => By(i => i.EffectiveSortName, names),
            "datecreated" => By(i => i.DateCreated),
            "premieredate" => By(i => i.PremiereDate ?? (i.Year is { } y ? new DateTimeOffset(y, 1, 1, 0, 0, 0, TimeSpan.Zero).ToUnixTimeMilliseconds() : long.MinValue)),
            "productionyear" => By(i => i.Year ?? int.MinValue),
            "communityrating" or "criticrating" => By(i => i.CommunityRating ?? -1),
            "runtime" => By(i => i.Media?.DurationMs ?? 0),
            "dateplayed" or "datelastplayed" => By(i => view.DataOf(i.Id)?.LastPlayedAt ?? 0),
            "playcount" => By(i => view.DataOf(i.Id)?.PlayCount ?? 0),
            "isfavoriteorliked" => By(i => view.IsFavorite(i)),
            "isplayed" or "isunplayed" => By(i => view.IsPlayed(i)),
            "isfolder" => By(i => i.IsFolder),
            "indexnumber" => By(i => i.IndexNumber ?? 0),
            "parentindexnumber" => By(i => i.ParentIndexNumber ?? 0),
            "seriessortname" => By(i => i.Series?.EffectiveSortName ?? i.EffectiveSortName, names),
            "datelastcontentadded" => By(i => i.IsFolder ? i.Descendants().Select(d => d.DateCreated).DefaultIfEmpty(i.DateCreated).Max() : i.DateCreated),
            "random" => By(_ => Random.Shared.Next()),
            // "Default" and unknown keys: the catalog's own order (sibling SortOrder).
            _ => By(i => i.TreeOrder),
        };
    }
}
