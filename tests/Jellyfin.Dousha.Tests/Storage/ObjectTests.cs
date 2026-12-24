using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Threading.Tasks;
using Jellyfin.Dousha.Storage;
using Moq;
using Xunit;

namespace Jellyfin.Dousha.Tests.Storage;

public sealed class ObjectTests : IDisposable
{
    private readonly FakeHttp _http = new();
    private readonly FakeConfig _config = new();

    public void Dispose() => _http.Dispose();

    private ObjectReader Reader()
        => new(_http, Mock.Of<IServiceProvider>(s => s.GetService(typeof(IDoushaConfigStore)) == _config));

    [Fact]
    public void Urls_follow_the_bucket_style_and_encode_keys()
    {
        _config.Set(StorageAccess.Backend);
        var storage = _config.Current.Storages[0];

        Assert.Equal("https://s3.example/bucket/media/a%20b/x%23.mp4", ObjectUrls.Bucket(storage, "media/a b/x#.mp4").AbsoluteUri);
        Assert.Equal("http://bucket.s3.example/k", ObjectUrls.Bucket(storage with { ForcePathStyle = false, UseHttp = true, Endpoint = "https://s3.example/" }, "k").AbsoluteUri);
        Assert.Equal("https://worker.example/m/t/s1/media/a.mp4", ObjectUrls.WorkerMedia(FakeConfig.Worker, "t", "s1", "media/a.mp4"));
    }

    [Fact]
    public async Task Backend_reads_with_a_signed_get_and_maps_404_to_null()
    {
        _config.Set(StorageAccess.Backend);
        var storage = _config.Current.Storages[0];
        var cancellationToken = TestContext.Current.CancellationToken;
        _http.Respond = _ => new HttpResponseMessage(HttpStatusCode.NotFound);
        Assert.Null(await Reader().OpenAsync(storage, "media/a/x", cancellationToken));
        Assert.StartsWith("AWS4-HMAC-SHA256 Credential=key-id/", _http.Requests[0].Authorization, StringComparison.Ordinal);

        _http.Respond = _ => new HttpResponseMessage(HttpStatusCode.Forbidden);
        await Assert.ThrowsAsync<HttpRequestException>(() => Reader().OpenAsync(storage, "media/a/x", cancellationToken));
    }

    [Fact]
    public async Task Worker_reads_through_the_admin_route_and_playlists_are_cached()
    {
        _config.Set(StorageAccess.Worker);
        var storage = _config.Current.Storages[0];
        _http.Respond = _ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("#EXTM3U") };
        var cache = new PlaylistCache(Reader());

        Assert.Equal("#EXTM3U", await cache.GetAsync(storage, "media/a/x.m3u8", TestContext.Current.CancellationToken));
        Assert.Equal("#EXTM3U", await cache.GetAsync(storage, "media/a/x.m3u8", TestContext.Current.CancellationToken));

        var request = Assert.Single(_http.Requests);
        Assert.Equal("https://worker.example/admin/v1/object/s1/media/a/x.m3u8", request.Url);
        Assert.Equal("Bearer worker-secret", request.Authorization);
    }
}
