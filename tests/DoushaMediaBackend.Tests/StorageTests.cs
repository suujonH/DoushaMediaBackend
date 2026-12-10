using DoushaMediaBackend.Catalog;
using DoushaMediaBackend.Playback;
using DoushaMediaBackend.Storage;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace DoushaMediaBackend.Tests;

public sealed class StorageTests
{
    private static S3MediaStorage Create(string mediaBaseUrl)
    {
        var options = Options.Create(new DoushaOptions
        {
            DataDir = Path.Combine(Path.GetTempPath(), "dousha-tests", Guid.NewGuid().ToString("N")),
            MediaBaseUrl = mediaBaseUrl,
            S3 = new S3Options { Endpoint = "https://s3.example.com", Bucket = "media", AccessKeyId = "AKIDEXAMPLE", SecretAccessKey = "secret" },
        });
        var services = new ServiceCollection().AddHttpClient().BuildServiceProvider();
        return new S3MediaStorage(options, new CatalogStore(options, NullLogger<CatalogStore>.Instance),
            new MemoryCache(new MemoryCacheOptions()), services.GetRequiredService<IHttpClientFactory>(), NullLogger<S3MediaStorage>.Instance);
    }

    [Fact]
    public void PresignsWithoutBaseUrl()
    {
        using var storage = Create("");
        var url = storage.GetUrl("media/abc/video/1080-h265.mp4");
        Assert.False(storage.HasPublicBaseUrl);
        Assert.StartsWith("https://s3.example.com/media/media/abc/video/1080-h265.mp4?", url);
        Assert.Contains("X-Amz-Signature=", url);
    }

    [Fact]
    public void UsesMediaBaseUrlWhenSet()
    {
        using var storage = Create("https://cdn.example.com/m/");
        Assert.True(storage.HasPublicBaseUrl);
        Assert.Equal("https://cdn.example.com/m/media/a%20b/x.m3u8", storage.GetUrl("media/a b/x.m3u8"));
    }

    [Fact]
    public void CombineResolvesRelativeKeys()
    {
        Assert.Equal("media/x/video/a.mp4", HlsPlaylists.Combine("media/x/video/", "a.mp4"));
        Assert.Equal("media/x/subs/0.vtt", HlsPlaylists.Combine("media/x/video/", "../subs/0.vtt"));
    }

    [Theory]
    [InlineData("hevc,h264", "h265")]
    [InlineData("h264", "h264")]
    [InlineData(null, "h264")]
    [InlineData("vp9", "h264")]
    public void ChoosesCodecByClientSupport(string? client, string expected)
    {
        Assert.Equal(expected, VideoCodecs.Choose(["h265", "h264"], VideoCodecs.Parse(client)));
    }
}
