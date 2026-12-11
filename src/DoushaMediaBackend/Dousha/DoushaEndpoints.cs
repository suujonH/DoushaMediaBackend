using System.Text.Json;
using DoushaMediaBackend.Auth;
using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.Jellyfin;

namespace DoushaMediaBackend.Dousha;

/// <summary>/dousha/v1 extension API for DoushaMediaWeb (ARCHITECTURE §7). JSON is camelCase; ids use the Jellyfin "N" format.</summary>
public static class DoushaEndpoints
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
    };

    private static IResult Json(object value) => Results.Json(value, JsonOptions);

    public static void MapDoushaEndpoints(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/dousha/v1").RequireJellyfinAuth();

        g.MapGet("/catalog/version", (CatalogStore store) => Json(new { version = store.Current.Version, generatedAt = store.Current.GeneratedAt }));

        g.MapGet("/libraries", (CatalogStore store) => Json(store.Current.Libraries.Select(l => new
        {
            id = Ids.N(l.Id),
            name = l.Name,
            category = l.Category,
            sortOrder = l.SortOrder,
            collectionType = l.CollectionType,
            childCount = l.RootItems.Count,
        })));

        g.MapGet("/items/{id}", (HttpContext ctx, string id) =>
        {
            var view = ctx.View();
            var item = view.FindItem(id);
            return item is null ? Results.NotFound() : Json(ToJson(item, view));
        });

        g.MapGet("/items/{id}/children", (HttpContext ctx, string id) =>
        {
            var view = ctx.View();
            List<CatalogItem> children;
            if (Ids.Parse(id) is { } gid && view.Catalog.LibraryById.TryGetValue(gid, out var lib))
            {
                children = lib.RootItems;
            }
            else if (view.FindItem(id) is { } item)
            {
                children = item.Children;
            }
            else
            {
                return Results.NotFound();
            }

            var kinds = Q.List(ctx.Request.Query, "kinds").ToHashSet(StringComparer.OrdinalIgnoreCase);
            IEnumerable<CatalogItem> list = kinds.Count == 0 ? children : children.Where(c => kinds.Contains(c.Kind));
            var sort = Q.Get(ctx.Request.Query, "sort")?.ToLowerInvariant();
            var desc = sort?.StartsWith('-') == true;
            list = sort?.TrimStart('-') switch
            {
                "name" => list.OrderBy(c => c.EffectiveSortName, StringComparer.CurrentCultureIgnoreCase),
                "datecreated" => list.OrderBy(c => c.DateCreated),
                "year" => list.OrderBy(c => c.Year ?? 0),
                _ => list.OrderBy(c => c.SortOrder).ThenBy(c => c.EffectiveSortName, StringComparer.CurrentCultureIgnoreCase),
            };
            if (desc)
            {
                list = list.Reverse();
            }

            return Json(new { items = list.Select(c => ToJson(c, view)).ToList() });
        });

        g.MapGet("/images/{imageId}", (HttpContext ctx, string imageId, CatalogStore store) =>
            MediaEndpoints.ImageBytes(ctx, store.Current, imageId, immutable: true));

        g.MapGet("/items/{id}/media", (HttpContext ctx, string id) =>
        {
            var view = ctx.View();
            var item = view.FindItem(id);
            if (item?.Media is not { } media)
            {
                return Results.NotFound();
            }

            var token = Uri.EscapeDataString(ctx.Session().AccessToken);
            var itemId = Ids.N(item.Id);
            var root = media.Video.Count > 0 ? "videos" : "audio";
            var codec = Q.Get(ctx.Request.Query, "videoCodec");
            var master = $"/{root}/{itemId}/master.m3u8?MediaSourceId={itemId}&ApiKey={token}" + (codec is null ? "" : "&VideoCodec=" + Uri.EscapeDataString(codec));
            var streams = ItemMapper.MediaStreams(item, null, null);
            var audioStreams = streams.Where(s => s.Type == "Audio").ToList();
            var subtitleStreams = streams.Where(s => s.Type == "Subtitle").ToList();
            return Json(new
            {
                itemId,
                masterUrl = master,
                duration = media.DurationMs,
                sourceSha256 = media.SourceSha256,
                video = media.Video.Select(v => new { id = v.RenditionId, codec = v.Codec, codecs = v.Codecs, width = v.Width, height = v.Height, frameRate = v.FrameRate, bitRate = v.BitRate, peakBitRate = v.PeakBitRate }),
                audio = media.Audio.Select((a, i) => new
                {
                    index = audioStreams[i].Index, trackIndex = a.TrackIndex, codec = a.Codec, channels = a.Channels, bitRate = a.BitRate,
                    language = a.Language, title = a.Title, isDefault = a.IsDefault,
                    url = $"/audio/{itemId}/universal?ApiKey={token}",
                }),
                subtitles = media.Subtitles.Select((s, i) => new
                {
                    index = subtitleStreams[i].Index, trackIndex = s.TrackIndex, format = s.Format, language = s.Language, title = s.Title,
                    isDefault = s.IsDefault, isForced = s.IsForced,
                    url = $"/Videos/{itemId}/{itemId}/Subtitles/{subtitleStreams[i].Index}/0/Stream.{(s.Format == "webvtt" ? "vtt" : "sup")}?ApiKey={token}",
                }),
                chapters = media.Chapters.Select(c => new { index = c.ChapterIndex, start = c.StartMs, name = c.Name, imageId = c.ImageId }),
                trickplay = media.Trickplay.GroupBy(t => t.Width).Select(grp =>
                {
                    var first = grp.First();
                    var img = view.Catalog.Images.GetValueOrDefault(first.ImageId);
                    return new
                    {
                        width = grp.Key,
                        height = img is null ? (int?)null : img.Height / Math.Max(1, first.TileRows),
                        tileColumns = first.TileColumns,
                        tileRows = first.TileRows,
                        intervalMs = first.IntervalMs,
                        tiles = grp.OrderBy(t => t.TileIndex).Select(t => new { index = t.TileIndex, imageId = t.ImageId }),
                    };
                }),
            });
        });

        app.MapPost("/dousha/v1/catalog", async (HttpContext ctx, CatalogStore store) =>
        {
            // Catalogs can be large; lift the default request size limits for this endpoint only.
            if (ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } size)
            {
                size.MaxRequestBodySize = null;
            }

            Stream body = ctx.Request.Body;
            if (ctx.Request.HasFormContentType)
            {
                ctx.Features.Set<Microsoft.AspNetCore.Http.Features.IFormFeature>(new Microsoft.AspNetCore.Http.Features.FormFeature(
                    ctx.Request, new Microsoft.AspNetCore.Http.Features.FormOptions { MultipartBodyLengthLimit = long.MaxValue }));
                var form = await ctx.Request.ReadFormAsync(ctx.RequestAborted);
                if (form.Files.Count == 0)
                {
                    return Results.BadRequest("no file in the form");
                }

                body = form.Files[0].OpenReadStream();
            }

            try
            {
                var snap = await store.ReplaceAsync(body, ctx.RequestAborted);
                return Json(new { version = snap.Version, generatedAt = snap.GeneratedAt, items = snap.Items.Count });
            }
            catch (InvalidDataException ex)
            {
                return Results.Text(ex.Message, statusCode: 400);
            }
            catch (Microsoft.Data.Sqlite.SqliteException ex)
            {
                return Results.Text("invalid catalog: " + ex.Message, statusCode: 400);
            }
        }).RequireAdmin().DisableAntiforgery();
    }

    private static object ToJson(CatalogItem item, UserView view)
    {
        var data = view.DataOf(item.Id);
        var primary = item.ImageId("Primary");
        var primaryMeta = primary is null ? null : view.Catalog.Images.GetValueOrDefault(primary);
        return new
        {
            id = Ids.N(item.Id),
            libraryId = Ids.N(item.LibraryId),
            parentId = item.Parent is null ? null : Ids.N(item.Parent.Id),
            kind = item.Kind,
            jellyfinType = item.JellyfinType,
            name = item.Name,
            sortName = item.SortName,
            sortOrder = item.SortOrder,
            overview = item.Overview,
            year = item.Year,
            premiereDate = item.PremiereDate,
            officialRating = item.OfficialRating,
            communityRating = item.CommunityRating,
            genres = item.Genres,
            studios = item.Studios,
            people = item.People.Select(p => new { name = p.Name, role = p.Role, type = p.Type }),
            providerIds = item.ProviderIds,
            extra = item.Extra.Select(f => new { name = f.Name, value = f.Value }),
            dateCreated = item.DateCreated,
            dateModified = item.DateModified,
            childCount = item.IsFolder ? item.Children.Count : (int?)null,
            indexNumber = item.IndexNumber,
            duration = item.Media?.DurationMs,
            width = item.Kind == ItemKinds.Image ? primaryMeta?.Width : item.Media?.Video.Select(v => (int?)v.Width).Max(),
            height = item.Kind == ItemKinds.Image ? primaryMeta?.Height : item.Media?.Video.Select(v => (int?)v.Height).Max(),
            images = item.Images.Select(i =>
            {
                var meta = view.Catalog.Images.GetValueOrDefault(i.ImageId);
                return new { type = i.Type, ordinal = i.Ordinal, imageId = i.ImageId, width = meta?.Width, height = meta?.Height };
            }),
            userData = new
            {
                played = view.IsPlayed(item),
                isFavorite = data?.IsFavorite == true,
                playbackPositionTicks = data?.PlaybackPositionTicks ?? 0,
                lastPlayedAt = data?.LastPlayedAt,
            },
        };
    }
}
