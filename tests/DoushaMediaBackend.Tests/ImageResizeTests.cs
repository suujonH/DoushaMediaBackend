using System.Net;
using Microsoft.Data.Sqlite;
using SkiaSharp;
using static DoushaMediaBackend.Tests.CatalogFixture;

namespace DoushaMediaBackend.Tests;

/// <summary>Replaces the fixture's fake backdrop bytes with a real 1280x720 JPEG so it can be decoded.</summary>
public sealed class ImageTestApp : TestApp
{
    public ImageTestApp()
    {
        using var bitmap = new SKBitmap(1280, 720);
        using (var canvas = new SKCanvas(bitmap))
        {
            canvas.Clear(SKColors.SteelBlue);
            using var paint = new SKPaint { Color = SKColors.Orange };
            canvas.DrawCircle(640, 360, 200, paint);
        }

        using var image = SKImage.FromBitmap(bitmap);
        using var data = image.Encode(SKEncodedImageFormat.Jpeg, 90);
        BackdropBytes = data.ToArray();

        using var conn = new SqliteConnection("Data Source=" + Path.Combine(DataDir, "catalog.db") + ";Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "UPDATE Image SET Data = $d WHERE Id = $id";
        cmd.Parameters.AddWithValue("$d", BackdropBytes);
        cmd.Parameters.AddWithValue("$id", BackdropId);
        cmd.ExecuteNonQuery();
    }

    public byte[] BackdropBytes { get; }
}

public sealed class ImageResizeTests : IClassFixture<ImageTestApp>
{
    private readonly ImageTestApp _app;

    public ImageResizeTests(ImageTestApp app) => _app = app;

    private string Url(string query) => $"/Items/{N(Movie)}/Images/Backdrop/0?tag={BackdropId}" + query;

    private async Task<HttpResponseMessage> GetAsync(string query)
    {
        var response = await _app.CreateClient().GetAsync(Url(query));
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return response;
    }

    [Fact]
    public async Task NoParamsReturnsOriginalBytes()
    {
        var response = await GetAsync("");
        Assert.Equal(_app.BackdropBytes, await response.Content.ReadAsByteArrayAsync());
        Assert.Equal("image/jpeg", response.Content.Headers.ContentType!.MediaType);
    }

    [Fact]
    public async Task MaxWidthResizesKeepingAspect()
    {
        var response = await GetAsync("&maxWidth=480");
        Assert.Equal("image/jpeg", response.Content.Headers.ContentType!.MediaType);
        Assert.Contains("immutable", response.Headers.CacheControl!.ToString());
        using var bitmap = SKBitmap.Decode(await response.Content.ReadAsByteArrayAsync());
        Assert.Equal(480, bitmap.Width);
        Assert.Equal(270, bitmap.Height);
    }

    [Fact]
    public async Task FillBoxCoversWithoutCropping()
    {
        var response = await GetAsync("&fillWidth=300&fillHeight=300");
        using var bitmap = SKBitmap.Decode(await response.Content.ReadAsByteArrayAsync());
        Assert.Equal(533, bitmap.Width);
        Assert.Equal(300, bitmap.Height);
    }

    [Fact]
    public async Task LargerMaxWidthDoesNotUpscale()
    {
        var response = await GetAsync("&maxWidth=4000");
        Assert.Equal(_app.BackdropBytes, await response.Content.ReadAsByteArrayAsync());

        var webp = await GetAsync("&maxWidth=4000&format=Webp");
        using var bitmap = SKBitmap.Decode(await webp.Content.ReadAsByteArrayAsync());
        Assert.Equal(1280, bitmap.Width);
    }

    [Fact]
    public async Task WebpFormatReturnsWebp()
    {
        var response = await GetAsync("&fillWidth=320&fillHeight=180&quality=80&format=Webp");
        Assert.Equal("image/webp", response.Content.Headers.ContentType!.MediaType);
        var bytes = await response.Content.ReadAsByteArrayAsync();
        Assert.Equal("RIFF"u8.ToArray(), bytes[..4]);
        Assert.Equal("WEBP"u8.ToArray(), bytes[8..12]);
        using var codec = SKCodec.Create(new MemoryStream(bytes));
        Assert.Equal(SKEncodedImageFormat.Webp, codec.EncodedFormat);
        Assert.Equal(320, codec.Info.Width);
    }

    [Fact]
    public async Task CacheHitReturnsSameBytesAndHeadWorks()
    {
        var first = await GetAsync("&MAXWIDTH=200");
        var second = await GetAsync("&maxwidth=200");
        Assert.Equal(await first.Content.ReadAsByteArrayAsync(), await second.Content.ReadAsByteArrayAsync());
        Assert.Equal(first.Headers.ETag, second.Headers.ETag);
        Assert.NotEqual($"\"{BackdropId}\"", first.Headers.ETag!.Tag);

        var client = _app.CreateClient();
        var head = await client.SendAsync(new HttpRequestMessage(HttpMethod.Head, Url("&maxWidth=200")));
        Assert.Equal(HttpStatusCode.OK, head.StatusCode);

        var conditional = new HttpRequestMessage(HttpMethod.Get, Url("&maxWidth=200"));
        conditional.Headers.IfNoneMatch.Add(first.Headers.ETag);
        Assert.Equal(HttpStatusCode.NotModified, (await client.SendAsync(conditional)).StatusCode);
    }
}
