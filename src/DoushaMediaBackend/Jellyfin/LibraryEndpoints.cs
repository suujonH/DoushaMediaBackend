using DoushaMediaBackend.Auth;
using DoushaMediaBackend.Catalog;

namespace DoushaMediaBackend.Jellyfin;

public static class LibraryEndpoints
{
    private static readonly QueryResult<BaseItemDto> EmptyResult = new() { Items = [], TotalRecordCount = 0, StartIndex = 0 };

    public static void MapLibraryEndpoints(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("").RequireJellyfinAuth();

        IResult Views(HttpContext ctx, string? userId)
        {
            var view = ctx.View(userId);
            var items = view.Catalog.Libraries.Select(l => ItemMapper.Library(l, view)).ToList();
            return Results.Ok(new QueryResult<BaseItemDto> { Items = items, TotalRecordCount = items.Count, StartIndex = 0 });
        }

        g.MapGet("/UserViews", (HttpContext ctx) => Views(ctx, null));
        g.MapGet("/Users/{userId}/Views", (HttpContext ctx, string userId) => Views(ctx, userId));
        g.MapGet("/Library/MediaFolders", (HttpContext ctx) => Views(ctx, null));
        g.MapGet("/UserViews/GroupingOptions", () => Array.Empty<object>());
        g.MapGet("/Users/{userId}/GroupingOptions", () => Array.Empty<object>());

        g.MapGet("/Items", (HttpContext ctx) => ItemQuery.Run(ctx.View(), ctx.Request.Query));
        g.MapGet("/Users/{userId}/Items", (HttpContext ctx, string userId) => ItemQuery.Run(ctx.View(userId), ctx.Request.Query));

        IResult Resume(HttpContext ctx, string? userId) => Results.Ok(GetResume(ctx.View(userId), ctx.Request.Query));
        g.MapGet("/UserItems/Resume", (HttpContext ctx) => Resume(ctx, null));
        g.MapGet("/Users/{userId}/Items/Resume", (HttpContext ctx, string userId) => Resume(ctx, userId));

        IResult Latest(HttpContext ctx, string? userId) => Results.Ok(GetLatest(ctx.View(userId), ctx.Request.Query));
        g.MapGet("/Items/Latest", (HttpContext ctx) => Latest(ctx, null));
        g.MapGet("/Users/{userId}/Items/Latest", (HttpContext ctx, string userId) => Latest(ctx, userId));

        IResult GetItem(HttpContext ctx, string? userId, string itemId)
        {
            var view = ctx.View(userId);
            if (Ids.Parse(itemId) is { } id && view.Catalog.LibraryById.TryGetValue(id, out var lib))
            {
                return Results.Ok(ItemMapper.Library(lib, view));
            }

            var item = view.FindItem(itemId);
            return item is null ? Results.NotFound() : Results.Ok(ItemMapper.Item(item, view));
        }

        g.MapGet("/Items/{itemId}", (HttpContext ctx, string itemId) => GetItem(ctx, null, itemId));
        g.MapGet("/Users/{userId}/Items/{itemId}", (HttpContext ctx, string userId, string itemId) => GetItem(ctx, userId, itemId));

        g.MapGet("/Items/{itemId}/Ancestors", (HttpContext ctx, string itemId) =>
        {
            var view = ctx.View();
            var item = view.FindItem(itemId);
            if (item is null)
            {
                return Results.NotFound();
            }

            var list = new List<BaseItemDto>();
            for (var p = item.Parent; p is not null; p = p.Parent)
            {
                list.Add(ItemMapper.Item(p, view, new HashSet<string>()));
            }

            list.Add(ItemMapper.Library(item.Library, view));
            return Results.Ok(list);
        });

        g.MapGet("/Shows/{seriesId}/Seasons", (HttpContext ctx, string seriesId) =>
        {
            var view = ctx.View();
            var series = view.FindItem(seriesId);
            if (series is null)
            {
                return Results.NotFound();
            }

            var seasons = series.Children.Where(c => c.JellyfinType == "Season").ToList();
            seasons = ItemQuery.Filter(seasons, view, ctx.Request.Query).ToList();
            var fields = Q.Fields(ctx.Request.Query);
            var dtos = seasons.Select(s => ItemMapper.Item(s, view, fields)).ToList();
            return Results.Ok(new QueryResult<BaseItemDto> { Items = dtos, TotalRecordCount = dtos.Count, StartIndex = 0 });
        });

        g.MapGet("/Shows/{seriesId}/Episodes", (HttpContext ctx, string seriesId) =>
        {
            var view = ctx.View();
            var q = ctx.Request.Query;
            var series = view.FindItem(seriesId);
            if (series is null)
            {
                return Results.NotFound();
            }

            IEnumerable<CatalogItem> episodes = Episodes(series);
            if (Ids.Parse(Q.Get(q, "SeasonId")) is { } seasonId)
            {
                episodes = episodes.Where(e => e.Season?.Id == seasonId);
            }
            else if (Q.Int(q, "Season") is { } seasonNumber)
            {
                episodes = episodes.Where(e => e.ParentIndexNumber == seasonNumber);
            }

            var list = ItemQuery.Filter(episodes, view, q).ToList();
            if (Q.List(q, "SortBy").Count > 0)
            {
                list = ItemQuery.Sort(list, view, Q.List(q, "SortBy"), Q.List(q, "SortOrder"));
            }

            if (Ids.Parse(Q.Get(q, "StartItemId")) is { } startId)
            {
                var at = list.FindIndex(e => e.Id == startId);
                if (at > 0)
                {
                    list = list.Skip(at).ToList();
                }
            }

            var page = Q.Page(list, q);
            var fields = Q.Fields(q);
            return Results.Ok(new QueryResult<BaseItemDto>
            {
                Items = page.Items.Select(e => ItemMapper.Item(e, view, fields)).ToList(),
                TotalRecordCount = page.TotalRecordCount,
                StartIndex = page.StartIndex,
            });
        });

        g.MapGet("/Shows/NextUp", (HttpContext ctx) => GetNextUp(ctx.View(), ctx.Request.Query));
        g.MapGet("/Shows/Upcoming", () => EmptyResult);

        // Features this server does not have: answer with empty results so clients render normally.
        g.MapGet("/Items/{itemId}/Similar", () => EmptyResult);
        g.MapGet("/Movies/{itemId}/Similar", () => EmptyResult);
        g.MapGet("/Shows/{itemId}/Similar", () => EmptyResult);
        g.MapGet("/Movies/Recommendations", () => Array.Empty<object>());
        g.MapGet("/Items/{itemId}/Intros", () => EmptyResult);
        g.MapGet("/Users/{userId}/Items/{itemId}/Intros", () => EmptyResult);
        g.MapGet("/Items/{itemId}/SpecialFeatures", () => Array.Empty<object>());
        g.MapGet("/Users/{userId}/Items/{itemId}/SpecialFeatures", () => Array.Empty<object>());
        g.MapGet("/Items/{itemId}/LocalTrailers", () => Array.Empty<object>());
        g.MapGet("/Users/{userId}/Items/{itemId}/LocalTrailers", () => Array.Empty<object>());
        g.MapGet("/Items/{itemId}/ThemeMedia", () => new
        {
            ThemeVideosResult = new { Items = Array.Empty<object>(), TotalRecordCount = 0, StartIndex = 0 },
            ThemeSongsResult = new { Items = Array.Empty<object>(), TotalRecordCount = 0, StartIndex = 0 },
            SoundtrackSongsResult = new { Items = Array.Empty<object>(), TotalRecordCount = 0, StartIndex = 0 },
        });
        g.MapGet("/Items/{itemId}/ThemeSongs", () => EmptyResult);
        g.MapGet("/Items/{itemId}/ThemeVideos", () => EmptyResult);
        g.MapGet("/Items/{itemId}/MediaSegments", () => EmptyResult);
        g.MapGet("/MediaSegments/{itemId}", () => EmptyResult);
        g.MapGet("/Items/Filters", (HttpContext ctx) => Filters(ctx));
        g.MapGet("/Items/Filters2", (HttpContext ctx) => Filters(ctx));
        g.MapGet("/Genres", () => EmptyResult);
        g.MapGet("/MusicGenres", () => EmptyResult);
        g.MapGet("/Studios", () => EmptyResult);
        g.MapGet("/Persons", () => EmptyResult);
        g.MapGet("/Artists", () => EmptyResult);
        g.MapGet("/Artists/AlbumArtists", () => EmptyResult);
        g.MapGet("/Channels", () => EmptyResult);
        g.MapGet("/Playlists", () => EmptyResult);
        g.MapGet("/LiveTv/Programs/Recommended", () => EmptyResult);
        g.MapGet("/LiveTv/Channels", () => EmptyResult);

        g.MapGet("/Items/Counts", (HttpContext ctx) =>
        {
            var items = ctx.View().Catalog.Items.Values.Where(i => !i.HiddenFromJellyfin).ToList();
            int Count(string type) => items.Count(i => i.JellyfinType == type);
            return new
            {
                MovieCount = Count("Movie"), SeriesCount = Count("Series"), EpisodeCount = Count("Episode"), ArtistCount = 0,
                ProgramCount = 0, TrailerCount = 0, SongCount = Count("Audio"), AlbumCount = 0, MusicVideoCount = 0,
                BoxSetCount = Count("BoxSet"), BookCount = 0, ItemCount = items.Count,
            };
        });
    }

    private static object Filters(HttpContext ctx)
    {
        var view = ctx.View();
        var items = view.Catalog.Items.Values.Where(i => !i.HiddenFromJellyfin).ToList();
        if (Ids.Parse(ctx.Request.Query["ParentId"].ToString()) is { } pid)
        {
            items = items.Where(i => i.LibraryId == pid || i.Parent?.Id == pid).ToList();
        }

        return new
        {
            Genres = items.SelectMany(i => i.Genres).Distinct(StringComparer.OrdinalIgnoreCase).Order().ToArray(),
            Tags = Array.Empty<string>(),
            OfficialRatings = items.Select(i => i.OfficialRating).OfType<string>().Distinct().Order().ToArray(),
            Years = items.Select(i => i.Year).OfType<int>().Distinct().Order().ToArray(),
        };
    }

    public static List<CatalogItem> Episodes(CatalogItem series) =>
        series.Descendants().Where(d => d.JellyfinType == "Episode").OrderBy(d => d.TreeOrder).ToList();

    private static IEnumerable<CatalogItem> Scope(UserView view, IQueryCollection q)
    {
        var parentId = Ids.Parse(Q.Get(q, "ParentId"));
        if (parentId is { } pid)
        {
            if (view.Catalog.LibraryById.TryGetValue(pid, out var lib))
            {
                return lib.RootItems.SelectMany(r => new[] { r }.Concat(r.Descendants()));
            }

            return view.Catalog.Items.TryGetValue(pid, out var parent) ? parent.Descendants() : [];
        }

        return view.Catalog.Items.Values;
    }

    public static QueryResult<BaseItemDto> GetResume(UserView view, IQueryCollection q)
    {
        var items = Scope(view, q).Where(i => !i.HiddenFromJellyfin && i.Media is not null && view.IsResumable(i));
        var list = ItemQuery.Filter(items, view, q)
            .OrderByDescending(i => view.DataOf(i.Id)?.LastPlayedAt ?? 0)
            .ToList();
        var page = Q.Page(list, q);
        var fields = Q.Fields(q);
        return new QueryResult<BaseItemDto>
        {
            Items = page.Items.Select(i => ItemMapper.Item(i, view, fields)).ToList(),
            TotalRecordCount = page.TotalRecordCount,
            StartIndex = page.StartIndex,
        };
    }

    public static List<BaseItemDto> GetLatest(UserView view, IQueryCollection q)
    {
        var limit = Q.Int(q, "Limit") ?? 20;
        var include = Q.List(q, "IncludeItemTypes").ToHashSet(StringComparer.OrdinalIgnoreCase);
        var group = (Q.Bool(q, "GroupItems") ?? true) && !include.Contains("Episode");
        var isPlayed = Q.Bool(q, "IsPlayed");
        var candidates = Scope(view, q)
            .Where(i => !i.HiddenFromJellyfin && i.Media is not null)
            .Where(i => isPlayed is null ? !view.IsPlayed(i) : view.IsPlayed(i) == isPlayed)
            .OrderByDescending(i => i.DateCreated)
            .ThenBy(i => i.TreeOrder);

        var result = new List<CatalogItem>();
        var seen = new HashSet<Guid>();
        foreach (var item in candidates)
        {
            var shown = group && item.Series is { } s ? s : item;
            if (include.Count > 0 && !include.Contains(shown.JellyfinType))
            {
                continue;
            }

            if (seen.Add(shown.Id))
            {
                result.Add(shown);
                if (result.Count >= limit)
                {
                    break;
                }
            }
        }

        var fields = Q.Fields(q);
        return result.Select(i => ItemMapper.Item(i, view, fields)).ToList();
    }

    public static QueryResult<BaseItemDto> GetNextUp(UserView view, IQueryCollection q)
    {
        var seriesFilter = Ids.Parse(Q.Get(q, "SeriesId"));
        var parentId = Ids.Parse(Q.Get(q, "ParentId"));
        var series = view.Catalog.Items.Values.Where(i => i.JellyfinType == "Series");
        if (seriesFilter is { } sid)
        {
            series = series.Where(s => s.Id == sid);
        }
        else if (parentId is { } pid)
        {
            series = series.Where(s => s.LibraryId == pid || s.Parent?.Id == pid);
        }

        var found = new List<(CatalogItem Episode, long LastPlayed)>();
        foreach (var s in series)
        {
            var episodes = Episodes(s);
            var lastPlayedIndex = -1;
            long lastPlayedAt = 0;
            for (var i = 0; i < episodes.Count; i++)
            {
                var data = view.DataOf(episodes[i].Id);
                if (data is null)
                {
                    continue;
                }

                if (data.Played)
                {
                    lastPlayedIndex = i;
                }

                lastPlayedAt = Math.Max(lastPlayedAt, data.LastPlayedAt ?? 0);
            }

            if (lastPlayedIndex < 0 && seriesFilter is null)
            {
                continue;
            }

            var next = episodes.Skip(lastPlayedIndex + 1).FirstOrDefault(e => view.DataOf(e.Id)?.Played != true);
            if (next is not null)
            {
                found.Add((next, lastPlayedAt));
            }
        }

        var list = found.OrderByDescending(f => f.LastPlayed).Select(f => f.Episode).ToList();
        var page = Q.Page(list, q);
        var fields = Q.Fields(q);
        return new QueryResult<BaseItemDto>
        {
            Items = page.Items.Select(e => ItemMapper.Item(e, view, fields)).ToList(),
            TotalRecordCount = page.TotalRecordCount,
            StartIndex = page.StartIndex,
        };
    }
}
