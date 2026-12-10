using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using DoushaMediaBackend.Storage;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace DoushaMediaBackend.Tests;

/// <summary>Serves media playlists from memory and "presigns" by prefixing a fake host.</summary>
public sealed class FakeStorage : IMediaStorage
{
    public bool HasPublicBaseUrl { get; set; }

    public string GetUrl(string key) => "https://s3.test/bucket/" + key + "?X-Amz-Signature=sig";

    public Task<string?> GetTextAsync(string key, CancellationToken ct) => Task.FromResult<string?>(key switch
    {
        _ when key.EndsWith(".m3u8", StringComparison.Ordinal) =>
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI=\"" + Path.GetFileNameWithoutExtension(key) + ".mp4\",BYTERANGE=\"800@0\"\n"
            + "#EXTINF:6.0,\n#EXT-X-BYTERANGE:1000@800\n" + Path.GetFileNameWithoutExtension(key) + ".mp4\n#EXT-X-ENDLIST\n",
        _ when key.EndsWith(".vtt", StringComparison.Ordinal) => "WEBVTT\n\n00:00.000 --> 00:01.000\n你好\n",
        _ => null,
    });
}

public class TestApp : WebApplicationFactory<Program>
{
    public const string AdminPassword = "secret";
    public const string ApiKey = "static-key";

    public TestApp() : this(withAdmin: true)
    {
    }

    protected TestApp(bool withAdmin)
    {
        WithAdmin = withAdmin;
        DataDir = Path.Combine(Path.GetTempPath(), "dousha-tests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(DataDir);
        CatalogFixture.Create(Path.Combine(DataDir, "catalog.db"));
    }

    public bool WithAdmin { get; }

    public string DataDir { get; }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseSetting("Dousha:DataDir", DataDir);
        builder.UseSetting("Dousha:AdminPassword", WithAdmin ? AdminPassword : "");
        builder.UseSetting("Dousha:ApiKey", ApiKey);
        builder.UseSetting("Dousha:WebDir", Path.Combine(DataDir, "no-web"));
        builder.UseSetting("Dousha:Users:0:Name", "guest");
        builder.UseSetting("Dousha:Users:0:Password", "guest");
        builder.ConfigureServices(services =>
        {
            services.RemoveAll<IMediaStorage>();
            services.AddSingleton<FakeStorage>();
            services.AddSingleton<IMediaStorage>(sp => sp.GetRequiredService<FakeStorage>());
        });
    }

    public async Task<HttpClient> LoginAsync(string user = "admin", string password = AdminPassword)
    {
        var client = CreateClient();
        client.DefaultRequestHeaders.TryAddWithoutValidation("Authorization",
            "MediaBrowser Client=\"Test\", Device=\"xunit\", DeviceId=\"dev-" + user + "\", Version=\"1.0\"");
        var response = await client.PostAsJsonAsync("/Users/AuthenticateByName", new { Username = user, Pw = password });
        response.EnsureSuccessStatusCode();
        var json = await response.Content.ReadFromJsonAsync<JsonElement>();
        var token = json.GetProperty("AccessToken").GetString()!;
        client.DefaultRequestHeaders.Remove("Authorization");
        client.DefaultRequestHeaders.TryAddWithoutValidation("Authorization",
            $"MediaBrowser Client=\"Test\", Device=\"xunit\", DeviceId=\"dev-{user}\", Version=\"1.0\", Token=\"{token}\"");
        return client;
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        try
        {
            Directory.Delete(DataDir, recursive: true);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}

public static class HttpExtensions
{
    public static async Task<JsonElement> GetJsonAsync(this HttpClient client, string url)
    {
        var response = await client.GetAsync(url);
        Assert.True(response.IsSuccessStatusCode, $"GET {url} -> {(int)response.StatusCode}");
        return await response.Content.ReadFromJsonAsync<JsonElement>();
    }

    public static IEnumerable<JsonElement> Items(this JsonElement result) => result.GetProperty("Items").EnumerateArray();

    public static AuthenticationHeaderValue? None => null;
}

public sealed class WizardTestApp : TestApp
{
    public WizardTestApp() : base(withAdmin: false)
    {
    }
}
