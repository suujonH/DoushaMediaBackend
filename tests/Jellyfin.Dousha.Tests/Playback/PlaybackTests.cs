using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Security.Claims;
using System.Threading.Tasks;
using Jellyfin.Api.Models.MediaInfoDtos;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Dousha.Access;
using Jellyfin.Dousha.Playback;
using Jellyfin.Dousha.Storage;
using Jellyfin.Dousha.Tests.Access;
using Jellyfin.Dousha.Tests.Storage;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Dlna;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.MediaInfo;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Routing;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using Xunit;

namespace Jellyfin.Dousha.Tests.Playback;

public sealed class PlaybackTests : IDisposable
{
    private readonly Guid _itemId = Media.Entry.ItemId;
    private readonly User _user = new("u", "auth", "reset");
    private readonly Mock<IMediaIndex> _index = new();
    private readonly Mock<ILibraryManager> _library = new();
    private readonly Mock<IUserManager> _users = new();
    private readonly Mock<IMediaSourceManager> _sources = new();
    private readonly Video _item = new() { Name = "Film", Path = "dousha://movie/1" };
    private readonly TempDatabase _db = new();
    private readonly FakeConfig _config = new();
    private readonly FakeHttp _http = new();

    public PlaybackTests()
    {
        _item.Id = _itemId;
        _index.Setup(i => i.Find(_itemId)).Returns(Media.Entry);
        _users.Setup(u => u.GetUserById(_user.Id)).Returns(_user);
        _library.Setup(l => l.GetItemById<BaseItem>(_itemId, It.IsAny<User?>())).Returns(_item);
        _library.Setup(l => l.GetItemById(_itemId)).Returns(_item);
        var subtitle = new MediaStream { Type = MediaStreamType.Subtitle, Index = 5, Codec = "webvtt", IsExternal = true, Path = "/data/s.vtt" };
        _sources.Setup(s => s.GetStaticMediaSources(_item, false, _user))
            .Returns([new MediaSourceInfo { MediaStreams = [subtitle], DefaultSubtitleStreamIndex = -1 }]);
    }

    public void Dispose()
    {
        _http.Dispose();
        _db.Dispose();
    }

    private HttpContext Http(string method = "GET", string query = "")
    {
        var context = new DefaultHttpContext();
        context.Request.Method = method;
        context.Request.QueryString = new QueryString(query);
        context.User = new ClaimsPrincipal(new ClaimsIdentity(
            [new Claim("Jellyfin-UserId", _user.Id.ToString("N")), new Claim("Jellyfin-Token", "tok")],
            "test"));
        return context;
    }

    private async Task<(IActionResult? Result, bool Ran)> Filter(string template, HttpContext http, Guid? id = null, params object[] arguments)
    {
        var route = new RouteData();
        route.Values["itemId"] = (id ?? _itemId).ToString("N");
        var action = new ActionContext(http, route, new ActionDescriptor { AttributeRouteInfo = new AttributeRouteInfo { Template = template } });
        var values = arguments.Select((a, i) => (Key: "a" + i, Value: (object?)a)).ToDictionary(p => p.Key, p => p.Value);
        var context = new ActionExecutingContext(action, [], values, new object());
        var ran = false;
        var filter = new DoushaPlaybackFilter(_index.Object, _library.Object, _users.Object, _sources.Object, Mock.Of<IDeviceManager>());
        await filter.OnActionExecutionAsync(context, () =>
        {
            ran = true;
            return Task.FromResult(new ActionExecutedContext(action, [], new object()));
        });
        return (context.Result, ran);
    }

    [Theory]
    [InlineData("Videos/{itemId}/stream")]
    [InlineData("Videos/{itemId}/stream.{container}")]
    [InlineData("Videos/{itemId}/hls1/{playlistId}/{segmentId}.{container}")]
    [InlineData("Audio/{itemId}/universal")]
    [InlineData("Items/{itemId}/Download")]
    [InlineData("Items/{itemId}/File")]
    public async Task File_routes_are_closed_for_our_items(string template)
    {
        var (result, ran) = await Filter(template, Http());

        Assert.IsType<NotFoundResult>(result);
        Assert.False(ran);
    }

    [Fact]
    public async Task Other_items_and_routes_stay_stock()
    {
        Assert.True((await Filter("Videos/{itemId}/stream", Http(), Guid.NewGuid())).Ran);
        Assert.True((await Filter("Items/{itemId}", Http())).Ran);
        Assert.True((await Filter("Items/{itemId}/PlaybackInfo", Http(), Guid.NewGuid())).Ran);
    }

    [Fact]
    public async Task Pushed_items_without_media_never_reach_the_stock_action()
    {
        _index.Setup(i => i.Find(_itemId)).Returns((MediaEntry?)null);

        Assert.IsType<NotFoundResult>((await Filter("Videos/{itemId}/master.m3u8", Http())).Result);
        var (result, ran) = await Filter("Items/{itemId}/PlaybackInfo", Http());

        Assert.False(ran);
        var info = Assert.IsType<PlaybackInfoResponse>(Assert.IsType<ObjectResult>(result).Value);
        Assert.Equal(PlaybackErrorCode.NoCompatibleStream, info.ErrorCode);
    }

    [Fact]
    public async Task Playback_info_replaces_the_source()
    {
        var body = new PlaybackInfoDto
        {
            AudioStreamIndex = 1,
            AllowVideoStreamCopy = false,
            DeviceProfile = new DeviceProfile
            {
                TranscodingProfiles = [new TranscodingProfile { Type = DlnaProfileType.Video, Protocol = MediaStreamProtocol.hls, VideoCodec = "hevc,h264" }]
            }
        };

        var (result, ran) = await Filter("Items/{itemId}/PlaybackInfo", Http("POST"), null, body);

        Assert.False(ran);
        var info = Assert.IsType<PlaybackInfoResponse>(Assert.IsType<ObjectResult>(result).Value);
        var source = Assert.Single(info.MediaSources);
        var id = _itemId.ToString("N");
        Assert.Equal(
            $"/videos/{id}/master.m3u8?MediaSourceId={id}&PlaySessionId={info.PlaySessionId}&VideoCodec=hevc,h264&AudioStreamIndex=1&AllowVideoStreamCopy=false&ApiKey=tok",
            source.TranscodingUrl);
        Assert.False(source.SupportsDirectPlay);
        Assert.False(source.SupportsDirectStream);
        Assert.Equal(string.Empty, source.Path);
        Assert.Equal(1, source.DefaultAudioStreamIndex);
        Assert.Equal("hevc", source.MediaStreams[0].Codec);
        var subtitle = source.MediaStreams.Single(s => s.Type == MediaStreamType.Subtitle);
        Assert.Null(subtitle.Path);
        Assert.Equal($"/Videos/{id}/{id}/Subtitles/5/0/Stream.vtt?ApiKey=tok", subtitle.DeliveryUrl);
    }

    [Fact]
    public async Task Master_is_built_from_the_manifest()
    {
        var (result, _) = await Filter("Videos/{itemId}/master.m3u8", Http("GET", "?AudioStreamIndex=1&VideoCodec=hevc"));

        var content = Assert.IsType<ContentResult>(result).Content!;
        Assert.Contains("dousha/video/h265-1080.m3u8?ApiKey=tok\n", content, StringComparison.Ordinal);
        Assert.Contains("URI=\"dousha/audio/0.m3u8?ApiKey=tok\"", content, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Invisible_items_are_not_found()
    {
        _library.Setup(l => l.GetItemById<BaseItem>(_itemId, It.IsAny<User?>())).Returns((BaseItem?)null);

        Assert.IsType<NotFoundResult>((await Filter("Videos/{itemId}/master.m3u8", Http())).Result);
        Assert.IsType<NotFoundResult>(await Controller(StorageAccess.Backend).Media(_itemId, "v1.mp4", TestContext.Current.CancellationToken));
    }

    private DoushaMediaController Controller(StorageAccess access)
    {
        _config.Set(access);
        var tickets = new TicketStore(_db.Database);
        var revoker = new AccessRevoker(_db.Database, tickets);
        var grants = new WorkerGrants(tickets, revoker, new WorkerClient(_http), NullLogger<WorkerGrants>.Instance);
        var reader = new Mock<IObjectReader>();
        reader.Setup(r => r.OpenAsync(It.IsAny<StorageConfig>(), Media.Prefix + "v1.m3u8", It.IsAny<System.Threading.CancellationToken>()))
            .ReturnsAsync(() => new MemoryStream("#EXTM3U\n#EXT-X-MAP:URI=\"v1.mp4\"\nv1.mp4\n"u8.ToArray()));
        return new DoushaMediaController(_config, _index.Object, _library.Object, _users.Object, new PlaylistCache(reader.Object), revoker, grants)
        {
            ControllerContext = new ControllerContext { HttpContext = Http() }
        };
    }

    [Fact]
    public async Task Backend_playlists_point_to_the_media_route()
    {
        var result = await Controller(StorageAccess.Backend).Video(_itemId, "h264-1080", TestContext.Current.CancellationToken);

        Assert.Equal(
            "#EXTM3U\n#EXT-X-MAP:URI=\"../media/v1.mp4?ApiKey=tok\"\n../media/v1.mp4?ApiKey=tok\n",
            Assert.IsType<ContentResult>(result).Content);
    }

    [Fact]
    public async Task Backend_media_redirects_to_a_presigned_url_only_for_manifest_files()
    {
        var controller = Controller(StorageAccess.Backend);
        var cancellationToken = TestContext.Current.CancellationToken;

        var redirect = Assert.IsType<RedirectResult>(await controller.Media(_itemId, "v1.mp4", cancellationToken));
        Assert.StartsWith("https://s3.example/bucket/media/a/v1.mp4?X-Amz-Algorithm=", redirect.Url, StringComparison.Ordinal);
        Assert.False(redirect.Permanent);
        Assert.DoesNotContain("key-secret", redirect.Url, StringComparison.Ordinal);
        Assert.Equal("no-store", controller.Response.Headers.CacheControl);
        Assert.IsType<NotFoundResult>(await controller.Media(_itemId, "../b/v1.mp4", cancellationToken));
        Assert.IsType<NotFoundResult>(await controller.Media(_itemId, "other.mp4", cancellationToken));
    }

    [Fact]
    public async Task Worker_playlists_redirect_after_one_grant()
    {
        var controller = Controller(StorageAccess.Worker);
        var cancellationToken = TestContext.Current.CancellationToken;

        var redirect = Assert.IsType<RedirectResult>(await controller.Video(_itemId, "h264-1080", cancellationToken));
        await controller.Audio(_itemId, 0, cancellationToken);

        var ticket = TicketStore.TicketFor("worker-secret", "tok");
        Assert.Equal($"https://worker.example/m/{ticket}/s1/media/a/v1.m3u8", redirect.Url);
        var grant = Assert.Single(_http.Requests);
        Assert.Equal("https://worker.example/admin/v1/grants", grant.Url);
        Assert.Contains($"\"ticket\":\"{ticket}\"", grant.Body, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Redirect_survives_a_failing_worker()
    {
        _http.Respond = _ => new HttpResponseMessage(HttpStatusCode.InternalServerError);

        var result = await Controller(StorageAccess.Worker).Video(_itemId, "h264-1080", TestContext.Current.CancellationToken);

        Assert.IsType<RedirectResult>(result);
    }
}
