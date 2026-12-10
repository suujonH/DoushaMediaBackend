using System.Globalization;
using System.Text;
using System.Text.Json;
using DoushaMediaBackend.Auth;
using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.Playback;
using DoushaMediaBackend.Storage;

namespace DoushaMediaBackend.Jellyfin;

public static class MediaEndpoints
{
    private const string M3u8 = "application/vnd.apple.mpegurl";

    public static void MapMediaEndpoints(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("").RequireJellyfinAuth();

        g.MapGet("/Items/{itemId}/PlaybackInfo", (HttpContext ctx, string itemId) => PlaybackInfo(ctx, itemId));
        g.MapPost("/Items/{itemId}/PlaybackInfo", (HttpContext ctx, string itemId) => PlaybackInfo(ctx, itemId));

        foreach (var root in new[] { "/Videos", "/Audio" })
        {
            g.MapGet(root + "/{itemId}/master.m3u8", (HttpContext ctx, string itemId) => Master(ctx, itemId));
            g.MapGet(root + "/{itemId}/main.m3u8", (HttpContext ctx, string itemId) => Master(ctx, itemId));
            g.MapGet(root + "/{itemId}/hls/v/{renditionId}.m3u8", (HttpContext ctx, string itemId, string renditionId) => MediaPlaylist(ctx, itemId, renditionId, null));
            g.MapGet(root + "/{itemId}/hls/a/{track:int}.m3u8", (HttpContext ctx, string itemId, int track) => MediaPlaylist(ctx, itemId, null, track));
        }

        // Progressive audio: the audio product is a single fMP4 file.
        g.MapGet("/Audio/{itemId}/universal", (HttpContext ctx, string itemId) => AudioFile(ctx, itemId));
        g.MapGet("/Audio/{itemId}/stream", (HttpContext ctx, string itemId) => AudioFile(ctx, itemId));
        g.MapGet("/Audio/{itemId}/stream.{container}", (HttpContext ctx, string itemId) => AudioFile(ctx, itemId));

        g.MapGet("/Videos/{itemId}/{sourceId}/Subtitles/{index:int}/Stream.{format}", (HttpContext ctx, string itemId, int index) => Subtitle(ctx, itemId, index));
        g.MapGet("/Videos/{itemId}/{sourceId}/Subtitles/{index:int}/{startTicks:long}/Stream.{format}", (HttpContext ctx, string itemId, int index) => Subtitle(ctx, itemId, index));

        g.MapGet("/Videos/{itemId}/Trickplay/{width:int}/tiles.m3u8", (HttpContext ctx, string itemId, int width) => TrickplayPlaylist(ctx, itemId, width));
        // Trickplay tiles and images are requested by <img>/players without headers, so they stay public (ids are unguessable hashes).
        app.MapGet("/Videos/{itemId}/Trickplay/{width:int}/{index:int}.jpg", (HttpContext ctx, string itemId, int width, int index) => TrickplayTile(ctx, itemId, width, index));

        foreach (var method in new[] { "GET", "HEAD" })
        {
            app.MapMethods("/Items/{itemId}/Images/{type}", [method], (HttpContext ctx, string itemId, string type) => Image(ctx, itemId, type, null));
            app.MapMethods("/Items/{itemId}/Images/{type}/{index:int}", [method], (HttpContext ctx, string itemId, string type, int index) => Image(ctx, itemId, type, index));
        }

        g.MapGet("/Items/{itemId}/Images", (HttpContext ctx, string itemId) =>
        {
            var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
            if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item))
            {
                return Results.NotFound();
            }

            return Results.Ok(item.Images.Select(i => new
            {
                ImageType = i.Type,
                ImageIndex = i.Type.Equals("Backdrop", StringComparison.OrdinalIgnoreCase) ? i.Ordinal : (int?)null,
                ImageTag = i.ImageId,
                Path = "",
                Width = catalog.Images.GetValueOrDefault(i.ImageId)?.Width,
                Height = catalog.Images.GetValueOrDefault(i.ImageId)?.Height,
            }));
        });
    }

    private static async Task<IResult> PlaybackInfo(HttpContext ctx, string itemId)
    {
        var view = ctx.View();
        var item = view.FindItem(itemId);
        if (item?.Media is not { } media)
        {
            return Results.NotFound();
        }

        var q = ctx.Request.Query;
        using var body = HttpMethods.IsPost(ctx.Request.Method) ? await Json.BodyAsync(ctx.Request) : JsonDocument.Parse("{}");
        var root = body.RootElement;
        var maxBitrate = Q.Long(q, "MaxStreamingBitrate") ?? Json.Long(root, "MaxStreamingBitrate");
        var audioIndex = (int?)(Q.Long(q, "AudioStreamIndex") ?? Json.Long(root, "AudioStreamIndex"));
        var subtitleIndex = (int?)(Q.Long(q, "SubtitleStreamIndex") ?? Json.Long(root, "SubtitleStreamIndex"));
        var codecs = ClientCodecs(Json.Prop(root, "DeviceProfile")) ?? VideoCodecs.Parse(Q.Get(q, "VideoCodec"));

        var selectedAudio = ItemMapper.AudioByStreamIndex(media, audioIndex);
        var renditions = HlsPlaylists.SelectRenditions(media.Video, codecs, maxBitrate, selectedAudio?.BitRate ?? media.Audio.FirstOrDefault()?.BitRate ?? 0);
        var token = ctx.Session().AccessToken;
        var streams = ItemMapper.MediaStreams(item, renditions.FirstOrDefault(), token);
        var playSessionId = Guid.NewGuid().ToString("N");

        var url = new StringBuilder();
        url.Append(media.Video.Count > 0 ? "/videos/" : "/audio/").Append(Ids.N(item.Id)).Append("/master.m3u8");
        url.Append("?MediaSourceId=").Append(Ids.N(item.Id)).Append("&PlaySessionId=").Append(playSessionId);
        if (codecs is { Count: > 0 })
        {
            url.Append("&VideoCodec=").Append(string.Join(',', codecs.OrderByDescending(c => c).Select(VideoCodecs.ToClientName)));
        }

        if (selectedAudio is not null)
        {
            url.Append("&AudioStreamIndex=").Append(audioIndex!.Value.ToString(CultureInfo.InvariantCulture));
        }

        if (maxBitrate is > 0)
        {
            url.Append("&MaxStreamingBitrate=").Append(maxBitrate.Value.ToString(CultureInfo.InvariantCulture));
        }

        url.Append("&ApiKey=").Append(Uri.EscapeDataString(token));

        var source = ItemMapper.MediaSource(item, streams, url.ToString());
        if (selectedAudio is not null)
        {
            source.DefaultAudioStreamIndex = audioIndex;
        }

        if (subtitleIndex is { } si && (si == -1 || streams.Any(s => s.Type == "Subtitle" && s.Index == si)))
        {
            source.DefaultSubtitleStreamIndex = si;
        }

        return Results.Ok(new PlaybackInfoResponse { MediaSources = [source], PlaySessionId = playSessionId });
    }

    /// <summary>Video codecs of the HLS video transcoding profiles of a Jellyfin DeviceProfile.</summary>
    public static IReadOnlySet<string>? ClientCodecs(JsonElement? profile)
    {
        if (profile is not { ValueKind: JsonValueKind.Object } p || Json.Prop(p, "TranscodingProfiles") is not { ValueKind: JsonValueKind.Array } list)
        {
            return null;
        }

        HashSet<string>? codecs = null;
        foreach (var entry in list.EnumerateArray())
        {
            if (!string.Equals(Json.Str(entry, "Type"), "Video", StringComparison.OrdinalIgnoreCase)
                || !string.Equals(Json.Str(entry, "Protocol"), "hls", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            codecs ??= new HashSet<string>(StringComparer.Ordinal);
            foreach (var c in VideoCodecs.Parse(Json.Str(entry, "VideoCodec")) ?? new HashSet<string>())
            {
                codecs.Add(c);
            }
        }

        return codecs;
    }

    private static IResult Master(HttpContext ctx, string itemId)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item) || item.Media is not { } media)
        {
            return Results.NotFound();
        }

        var storage = ctx.RequestServices.GetRequiredService<IMediaStorage>();
        var q = ctx.Request.Query;
        var codecs = VideoCodecs.Parse(Q.Get(q, "VideoCodec"));
        var audio = ItemMapper.AudioByStreamIndex(media, Q.Int(q, "AudioStreamIndex"));
        var renditions = HlsPlaylists.SelectRenditions(media.Video, codecs, Q.Long(q, "MaxStreamingBitrate"), audio?.BitRate ?? 0);
        var token = Uri.EscapeDataString(ctx.Session().AccessToken);

        string VideoUri(VideoRendition v) => storage.HasPublicBaseUrl
            ? storage.GetUrl(v.PlaylistKey)
            : $"hls/v/{Uri.EscapeDataString(v.RenditionId)}.m3u8?ApiKey={token}";
        string AudioUri(AudioTrack a) => storage.HasPublicBaseUrl
            ? storage.GetUrl(a.PlaylistKey)
            : $"hls/a/{a.TrackIndex.ToString(CultureInfo.InvariantCulture)}.m3u8?ApiKey={token}";

        string text;
        try
        {
            text = HlsPlaylists.BuildMaster(renditions, media.Audio, audio?.TrackIndex, VideoUri, AudioUri);
        }
        catch (InvalidOperationException ex)
        {
            return Results.Problem(ex.Message, statusCode: 503);
        }

        ctx.Response.Headers.CacheControl = "no-cache";
        return Results.Text(text, M3u8);
    }

    private static async Task<IResult> MediaPlaylist(HttpContext ctx, string itemId, string? renditionId, int? audioTrack)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item) || item.Media is not { } media)
        {
            return Results.NotFound();
        }

        var key = renditionId is not null
            ? media.Video.FirstOrDefault(v => v.RenditionId == renditionId)?.PlaylistKey
            : media.Audio.FirstOrDefault(a => a.TrackIndex == audioTrack)?.PlaylistKey;
        if (key is null)
        {
            return Results.NotFound();
        }

        var storage = ctx.RequestServices.GetRequiredService<IMediaStorage>();
        try
        {
            var text = await storage.GetTextAsync(key, ctx.RequestAborted);
            if (text is null)
            {
                return Results.NotFound();
            }

            ctx.Response.Headers.CacheControl = "private, max-age=600";
            return Results.Text(HlsPlaylists.RewriteMedia(text, key, storage.GetUrl), M3u8);
        }
        catch (InvalidOperationException ex)
        {
            return Results.Problem(ex.Message, statusCode: 503);
        }
    }

    private static IResult AudioFile(HttpContext ctx, string itemId)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item) || item.Media?.Audio.FirstOrDefault() is not { } track)
        {
            return Results.NotFound();
        }

        return Results.Redirect(ctx.RequestServices.GetRequiredService<IMediaStorage>().GetUrl(track.Key));
    }

    private static async Task<IResult> Subtitle(HttpContext ctx, string itemId, int index)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item) || item.Media is not { } media
            || ItemMapper.SubtitleByStreamIndex(media, index) is not { } track)
        {
            return Results.NotFound();
        }

        var storage = ctx.RequestServices.GetRequiredService<IMediaStorage>();
        if (!track.Format.Equals("webvtt", StringComparison.OrdinalIgnoreCase))
        {
            return Results.Redirect(storage.GetUrl(track.Key));
        }

        // Text subtitles are proxied so web players need no CORS on the bucket.
        var text = await storage.GetTextAsync(track.Key, ctx.RequestAborted);
        return text is null ? Results.NotFound() : Results.Text(text, "text/vtt; charset=utf-8");
    }

    private static IResult TrickplayPlaylist(HttpContext ctx, string itemId, int width)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item) || item.Media is not { } media)
        {
            return Results.NotFound();
        }

        var tiles = media.Trickplay.Where(t => t.Width == width).OrderBy(t => t.TileIndex).ToList();
        if (tiles.Count == 0)
        {
            return Results.NotFound();
        }

        var info = ItemMapper.Trickplay(item, catalog)![Ids.N(item.Id)][width.ToString(CultureInfo.InvariantCulture)];
        var perTile = info.TileWidth * info.TileHeight;
        var tileSeconds = perTile * info.Interval / 1000.0;
        var sb = new StringBuilder();
        sb.Append(CultureInfo.InvariantCulture, $"#EXTM3U\n#EXT-X-TARGETDURATION:{(int)Math.Ceiling(tileSeconds)}\n#EXT-X-VERSION:7\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-IMAGES-ONLY\n\n");
        var remaining = info.ThumbnailCount;
        foreach (var tile in tiles)
        {
            var count = Math.Min(perTile, Math.Max(0, remaining));
            remaining -= count;
            var seconds = count * info.Interval / 1000.0;
            sb.Append(CultureInfo.InvariantCulture, $"#EXTINF:{seconds:0.###},\n");
            sb.Append(CultureInfo.InvariantCulture, $"#EXT-X-TILES:RESOLUTION={info.Width}x{info.Height},LAYOUT={info.TileWidth}x{info.TileHeight},DURATION={info.Interval / 1000.0:0.###}\n");
            sb.Append(CultureInfo.InvariantCulture, $"{tile.TileIndex}.jpg\n");
        }

        sb.Append("\n#EXT-X-ENDLIST\n");
        return Results.Text(sb.ToString(), M3u8);
    }

    private static IResult TrickplayTile(HttpContext ctx, string itemId, int width, int index)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item)
            || item.Media?.Trickplay.FirstOrDefault(t => t.Width == width && t.TileIndex == index) is not { } tile)
        {
            return Results.NotFound();
        }

        return ImageBytes(ctx, catalog, tile.ImageId, immutable: true);
    }

    private static IResult Image(HttpContext ctx, string itemId, string type, int? index)
    {
        var catalog = ctx.RequestServices.GetRequiredService<CatalogStore>().Current;
        if (Ids.Parse(itemId) is not { } id || !catalog.Items.TryGetValue(id, out var item))
        {
            return Results.NotFound();
        }

        string? imageId;
        if (type.Equals("Chapter", StringComparison.OrdinalIgnoreCase))
        {
            imageId = item.Media?.Chapters.FirstOrDefault(c => c.ChapterIndex == (index ?? 0))?.ImageId;
        }
        else
        {
            var ofType = item.Images.Where(i => i.Type.Equals(type, StringComparison.OrdinalIgnoreCase)).OrderBy(i => i.Ordinal).ToList();
            imageId = index is { } n ? ofType.ElementAtOrDefault(n)?.ImageId : ofType.FirstOrDefault()?.ImageId;
        }

        if (imageId is null)
        {
            return Results.NotFound();
        }

        // A tag in the URL pins the content (tags are content hashes), so it can be cached for good.
        var tag = ctx.Request.Query["tag"].ToString();
        return ImageBytes(ctx, catalog, imageId, immutable: string.Equals(tag, imageId, StringComparison.OrdinalIgnoreCase));
    }

    public static IResult ImageBytes(HttpContext ctx, CatalogSnapshot catalog, string imageId, bool immutable)
    {
        var request = ImageRequest.Parse(ctx.Request.Query);
        var etag = "\"" + imageId + (request is null ? "" : "-" + request.Key) + "\"";
        ctx.Response.Headers.CacheControl = immutable ? "public, max-age=31536000, immutable" : "public, max-age=86400";
        ctx.Response.Headers.ETag = etag;
        if (ctx.Request.Headers.IfNoneMatch.ToString() == etag)
        {
            return Results.StatusCode(304);
        }

        if (catalog.ReadImage(imageId) is not { } img)
        {
            return Results.NotFound();
        }

        if (request is not null && ctx.RequestServices.GetRequiredService<ImageResizer>().Get(imageId, img.Data, img.Mime, request) is { } resized)
        {
            return Results.Bytes(resized.Data, resized.Mime);
        }

        return Results.Bytes(img.Data, img.Mime);
    }
}
