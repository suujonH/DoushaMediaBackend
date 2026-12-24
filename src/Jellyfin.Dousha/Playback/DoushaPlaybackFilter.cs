using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading.Tasks;
using Jellyfin.Api.Constants;
using Jellyfin.Api.Extensions;
using Jellyfin.Api.Models.MediaInfoDtos;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Model.Dlna;
using MediaBrowser.Model.MediaInfo;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;

namespace Jellyfin.Dousha.Playback;

/// <summary>Answers Jellyfin's playback routes for uploaded items; ffmpeg must never see them.</summary>
public sealed class DoushaPlaybackFilter : IAsyncActionFilter
{
    private const string PlaybackInfoRoute = "items/{itemid}/playbackinfo";

    private static readonly HashSet<string> _masters = new(StringComparer.Ordinal)
    {
        "videos/{itemid}/master.m3u8", "videos/{itemid}/main.m3u8", "videos/{itemid}/live.m3u8"
    };

    private static readonly string[] _blocked =
    [
        "videos/{itemid}/stream", "videos/{itemid}/hls1/", "videos/{videoid}/{mediasourceid}/attachments/",
        "audio/{itemid}/stream", "audio/{itemid}/hls1/", "audio/{itemid}/universal", "audio/{itemid}/master.m3u8", "audio/{itemid}/main.m3u8",
        "items/{itemid}/download", "items/{itemid}/file"
    ];

    private readonly IMediaIndex _index;
    private readonly ILibraryManager _library;
    private readonly IUserManager _users;
    private readonly IMediaSourceManager _sources;
    private readonly IDeviceManager _devices;

    public DoushaPlaybackFilter(IMediaIndex index, ILibraryManager library, IUserManager users, IMediaSourceManager sources, IDeviceManager devices)
    {
        _index = index;
        _library = library;
        _users = users;
        _sources = sources;
        _devices = devices;
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        var result = Handle(context);
        if (result is null)
        {
            await next().ConfigureAwait(false);
        }
        else
        {
            context.Result = result;
        }
    }

    private static Guid RouteId(ActionExecutingContext context, string name)
        => Guid.TryParse(context.RouteData.Values[name]?.ToString(), out var id) ? id : Guid.Empty;

    private static string? Query(HttpRequest request, string name)
        => request.Query.TryGetValue(name, out var value) ? value.ToString() : null;

    private static long? Number(HttpRequest request, string name)
        => long.TryParse(Query(request, name), NumberStyles.Integer, CultureInfo.InvariantCulture, out var value) ? value : null;

    private static bool? Flag(HttpRequest request, string name)
        => bool.TryParse(Query(request, name), out var value) ? value : null;

    // Null lets the stock action run.
    private IActionResult? Handle(ActionExecutingContext context)
    {
        var template = context.ActionDescriptor.AttributeRouteInfo?.Template?.ToLowerInvariant();
        if (template is null)
        {
            return null;
        }

        var isInfo = template == PlaybackInfoRoute;
        var isMaster = _masters.Contains(template);
        if (!isInfo && !isMaster && !_blocked.Any(b => template.StartsWith(b, StringComparison.Ordinal)))
        {
            return null;
        }

        var itemId = RouteId(context, template.Contains("{videoid}", StringComparison.Ordinal) ? "videoId" : "itemId");

        // The stream routes can also pick the file through MediaSourceId.
        var ids = new List<Guid> { itemId };
        if (!isInfo && !isMaster)
        {
            var sourceId = context.RouteData.Values["mediaSourceId"]?.ToString() ?? Query(context.HttpContext.Request, "mediaSourceId");
            if (Guid.TryParse(sourceId, out var source))
            {
                ids.Add(source);
            }
        }

        foreach (var id in ids.Where(i => !i.Equals(Guid.Empty)))
        {
            var entry = _index.Find(id);
            if (entry is null && !DoushaPath.Is(_library.GetItemById(id)?.Path))
            {
                continue;
            }

            if (isInfo)
            {
                return PlaybackInfo(context, id, entry);
            }

            return isMaster && entry is not null ? Master(context, id, entry) : new NotFoundResult();
        }

        return null;
    }

    private IActionResult PlaybackInfo(ActionExecutingContext context, Guid itemId, MediaEntry? entry)
    {
        var request = context.HttpContext.Request;
        var principal = context.HttpContext.User;
        var body = context.ActionArguments.Values.OfType<PlaybackInfoDto>().FirstOrDefault();

        // As stock: only administrators may ask for another user.
        var own = principal.GetUserId();
        var userId = Guid.TryParse(Query(request, "userId"), out var asked) ? asked : body?.UserId ?? Guid.Empty;
        if (userId.Equals(Guid.Empty))
        {
            userId = own;
        }
        else if (!userId.Equals(own) && !principal.IsInRole(UserRoles.Administrator))
        {
            throw new SecurityException("Forbidden");
        }

        var item = ItemAccess.Visible(_library, _users, principal, userId, itemId);
        if (item is null)
        {
            return new NotFoundResult();
        }

        if (entry is null)
        {
            return new ObjectResult(new PlaybackInfoResponse { ErrorCode = PlaybackErrorCode.NoCompatibleStream });
        }

        var profile = body?.DeviceProfile;
        if (profile is null && HttpMethods.IsPost(request.Method))
        {
            profile = _devices.GetCapabilities(principal.GetDeviceId())?.DeviceProfile;
        }

        var options = new PlaybackOptions(
            Number(request, "MaxStreamingBitrate") ?? body?.MaxStreamingBitrate,
            (int?)Number(request, "AudioStreamIndex") ?? body?.AudioStreamIndex,
            (int?)Number(request, "SubtitleStreamIndex") ?? body?.SubtitleStreamIndex,
            PlaybackSources.ClientCodecs(profile) ?? VideoCodecs.Parse(Query(request, "VideoCodec")),
            Flag(request, "AllowVideoStreamCopy") ?? body?.AllowVideoStreamCopy,
            Flag(request, "AllowAudioStreamCopy") ?? body?.AllowAudioStreamCopy);

        var user = userId.Equals(Guid.Empty) ? null : _users.GetUserById(userId);
        var stored = _sources.GetStaticMediaSources(item, false, user!) is { Count: > 0 } all ? all[0] : null;
        var playSessionId = Guid.NewGuid().ToString("N", CultureInfo.InvariantCulture);
        var source = PlaybackSources.Build(entry, itemId, item.Name, stored, options, playSessionId, principal.GetToken() ?? string.Empty);
        return new ObjectResult(new PlaybackInfoResponse { MediaSources = [source], PlaySessionId = playSessionId });
    }

    private IActionResult Master(ActionExecutingContext context, Guid itemId, MediaEntry entry)
    {
        var request = context.HttpContext.Request;
        var principal = context.HttpContext.User;
        if (ItemAccess.Visible(_library, _users, principal, principal.GetUserId(), itemId) is null)
        {
            return new NotFoundResult();
        }

        var audio = HlsPlaylists.PickAudio(entry, (int?)Number(request, "AudioStreamIndex"));
        var video = HlsPlaylists.SelectRenditions(
            entry.Video,
            VideoCodecs.Parse(Query(request, "VideoCodec")),
            Number(request, "MaxStreamingBitrate"),
            audio?.BitRate ?? 0);
        var apiKey = "?ApiKey=" + Uri.EscapeDataString(principal.GetToken() ?? string.Empty);
        var playlist = HlsPlaylists.BuildMaster(
            video,
            entry.Audio,
            audio,
            v => $"dousha/video/{Uri.EscapeDataString(v.Id)}.m3u8{apiKey}",
            a => string.Create(CultureInfo.InvariantCulture, $"dousha/audio/{a.TrackIndex}.m3u8{apiKey}"));
        context.HttpContext.Response.Headers.CacheControl = "no-cache";
        return new ContentResult { Content = playlist, ContentType = "application/vnd.apple.mpegurl", StatusCode = StatusCodes.Status200OK };
    }
}
