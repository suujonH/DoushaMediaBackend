using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using static DoushaMediaBackend.Tests.CatalogFixture;

namespace DoushaMediaBackend.Tests;

public sealed class ApiTests : IClassFixture<TestApp>
{
    private readonly TestApp _app;

    public ApiTests(TestApp app) => _app = app;

    [Fact]
    public async Task PublicInfoNeedsNoAuth()
    {
        var info = await _app.CreateClient().GetJsonAsync("/System/Info/Public");
        Assert.Equal("Jellyfin Server", info.GetProperty("ProductName").GetString());
        Assert.True(info.GetProperty("StartupWizardCompleted").GetBoolean());
        Assert.Equal(32, info.GetProperty("Id").GetString()!.Length);
    }

    [Fact]
    public async Task AuthIsRequiredAndAcceptsAllTokenForms()
    {
        var anon = _app.CreateClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anon.GetAsync("/Users/Me")).StatusCode);

        var bad = await anon.PostAsJsonAsync("/Users/AuthenticateByName", new { Username = "admin", Pw = "wrong" });
        Assert.Equal(HttpStatusCode.Unauthorized, bad.StatusCode);

        var ok = await anon.PostAsJsonAsync("/Users/AuthenticateByName", new { Username = "admin", Pw = TestApp.AdminPassword });
        var result = await ok.Content.ReadFromJsonAsync<JsonElement>();
        var token = result.GetProperty("AccessToken").GetString()!;
        Assert.True(result.GetProperty("User").GetProperty("Policy").GetProperty("IsAdministrator").GetBoolean());
        Assert.Equal("Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider",
            result.GetProperty("User").GetProperty("Policy").GetProperty("AuthenticationProviderId").GetString());

        foreach (var (header, value) in new[]
                 {
                     ("Authorization", $"MediaBrowser Client=\"a\", Device=\"b\", DeviceId=\"c\", Version=\"1\", Token=\"{token}\""),
                     ("X-Emby-Authorization", $"MediaBrowser Token=\"{token}\""),
                     ("X-Emby-Token", token),
                 })
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, "/Users/Me");
            request.Headers.TryAddWithoutValidation(header, value);
            var response = await anon.SendAsync(request);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }

        Assert.Equal(HttpStatusCode.OK, (await anon.GetAsync("/Users/Me?api_key=" + token)).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await anon.GetAsync("/UserViews?ApiKey=" + TestApp.ApiKey)).StatusCode);
    }

    [Fact]
    public async Task UserViewsListLibrariesWithInferredCollectionType()
    {
        var client = await _app.LoginAsync();
        var views = (await client.GetJsonAsync("/UserViews")).Items().ToList();
        Assert.Equal(2, views.Count);
        Assert.Equal("CollectionFolder", views[0].GetProperty("Type").GetString());
        Assert.Equal("movies", views[0].GetProperty("CollectionType").GetString());
        Assert.Equal("tvshows", views[1].GetProperty("CollectionType").GetString());
        Assert.Equal(N(MovieLib), views[0].GetProperty("Id").GetString());

        var me = await client.GetJsonAsync("/Users/Me");
        var old = (await client.GetJsonAsync($"/Users/{me.GetProperty("Id").GetString()}/Views")).Items().Count();
        Assert.Equal(2, old);
    }

    [Fact]
    public async Task ItemsMapSessionsToSeasonsAndHideSessionImagesAndAudio()
    {
        var client = await _app.LoginAsync();
        var roots = (await client.GetJsonAsync($"/Items?ParentId={N(ShowLib)}")).Items().ToList();
        Assert.Single(roots);
        Assert.Equal("Series", roots[0].GetProperty("Type").GetString());

        var seasons = (await client.GetJsonAsync($"/Shows/{N(Series)}/Seasons")).Items().ToList();
        Assert.Equal(["Season One", "Season Two"], seasons.Select(s => s.GetProperty("Name").GetString()));
        Assert.Equal(2, seasons[1].GetProperty("IndexNumber").GetInt32());

        var children = (await client.GetJsonAsync($"/Items?ParentId={N(Season1)}")).Items().ToList();
        Assert.Equal(["Pilot", "Second"], children.Select(c => c.GetProperty("Name").GetString()));
        Assert.All(children, c => Assert.Equal("Episode", c.GetProperty("Type").GetString()));
        Assert.Equal(2, children[1].GetProperty("IndexNumber").GetInt32());

        var episodes = await client.GetJsonAsync($"/Users/{N(Guid.Empty)}/Items?Recursive=true&IncludeItemTypes=Episode&SortBy=SortName&SortOrder=Descending&Limit=2&StartIndex=0");
        Assert.Equal(3, episodes.GetProperty("TotalRecordCount").GetInt32());
        Assert.Equal(["Third", "Second"], episodes.Items().Select(e => e.GetProperty("Name").GetString()));

        var ep3 = await client.GetJsonAsync($"/Items/{N(Ep3)}");
        Assert.Equal(2, ep3.GetProperty("ParentIndexNumber").GetInt32());
        Assert.Equal(N(Series), ep3.GetProperty("SeriesId").GetString());
        Assert.Equal(PosterId, ep3.GetProperty("SeriesPrimaryImageTag").GetString());

        var search = (await client.GetJsonAsync("/Items?Recursive=true&SearchTerm=big")).Items().ToList();
        Assert.Equal("Movie", Assert.Single(search).GetProperty("Type").GetString());

        // Hidden from lists, but still addressable (Dousha web plays session audio via the Jellyfin item).
        var all = (await client.GetJsonAsync("/Items?Recursive=true")).Items().Select(i => i.GetProperty("Id").GetString()).ToList();
        Assert.DoesNotContain(N(SessionSong), all);
        Assert.DoesNotContain(N(SessionPhoto), all);
        Assert.Equal("Audio", (await client.GetJsonAsync($"/Items/{N(SessionSong)}")).GetProperty("Type").GetString());
    }

    [Fact]
    public async Task MovieDetailCarriesStreamsChaptersAndTrickplay()
    {
        var client = await _app.LoginAsync();
        var movie = await client.GetJsonAsync($"/Items/{N(Movie)}");
        Assert.Equal("Movie", movie.GetProperty("Type").GetString());
        Assert.Equal(100L * 60 * 10_000_000, movie.GetProperty("RunTimeTicks").GetInt64());
        Assert.Equal(PosterId, movie.GetProperty("ImageTags").GetProperty("Primary").GetString());
        Assert.Equal(BackdropId, movie.GetProperty("BackdropImageTags")[0].GetString());
        var streams = movie.GetProperty("MediaStreams").EnumerateArray().ToList();
        Assert.Equal(["Video", "Audio", "Audio", "Subtitle"], streams.Select(s => s.GetProperty("Type").GetString()));
        Assert.Equal(2, movie.GetProperty("Chapters").GetArrayLength());
        var trick = movie.GetProperty("Trickplay").GetProperty(N(Movie)).GetProperty("320");
        Assert.Equal(180, trick.GetProperty("Height").GetInt32());
        Assert.Equal(200, trick.GetProperty("ThumbnailCount").GetInt32());
    }

    [Fact]
    public async Task PlaybackInfoUsesDeviceProfileCodecs()
    {
        var client = await _app.LoginAsync();
        var hevcProfile = new
        {
            DeviceProfile = new
            {
                TranscodingProfiles = new[] { new { Type = "Video", Protocol = "hls", Container = "mp4", VideoCodec = "hevc,h264", AudioCodec = "aac" } },
            },
            AudioStreamIndex = 2,
        };
        var response = await client.PostAsJsonAsync($"/Items/{N(Movie)}/PlaybackInfo?UserId={N(Guid.Empty)}", hevcProfile);
        var info = await response.Content.ReadFromJsonAsync<JsonElement>();
        var source = Assert.Single(info.GetProperty("MediaSources").EnumerateArray());
        Assert.False(source.GetProperty("SupportsDirectPlay").GetBoolean());
        Assert.True(source.GetProperty("SupportsTranscoding").GetBoolean());
        Assert.Equal("hls", source.GetProperty("TranscodingSubProtocol").GetString());
        Assert.Equal(2, source.GetProperty("DefaultAudioStreamIndex").GetInt32());
        var url = source.GetProperty("TranscodingUrl").GetString()!;
        Assert.StartsWith($"/videos/{N(Movie)}/master.m3u8?", url);
        Assert.Contains("VideoCodec=hevc,h264", url);
        Assert.Contains("ApiKey=", url);
        var video = source.GetProperty("MediaStreams").EnumerateArray().First();
        Assert.Equal("hevc", video.GetProperty("Codec").GetString());
        var subtitle = source.GetProperty("MediaStreams").EnumerateArray().Last();
        Assert.Equal("External", subtitle.GetProperty("DeliveryMethod").GetString());

        // A client without HEVC gets H.264.
        var h264 = await client.PostAsJsonAsync($"/Items/{N(Movie)}/PlaybackInfo",
            new { DeviceProfile = new { TranscodingProfiles = new[] { new { Type = "Video", Protocol = "hls", VideoCodec = "h264" } } } });
        var h264Source = (await h264.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("MediaSources")[0];
        Assert.Contains("VideoCodec=h264", h264Source.GetProperty("TranscodingUrl").GetString());
        Assert.Equal("h264", h264Source.GetProperty("MediaStreams")[0].GetProperty("Codec").GetString());

        // The URL handed out plays without other auth.
        var master = await _app.CreateClient().GetAsync(url);
        Assert.Equal(HttpStatusCode.OK, master.StatusCode);
        Assert.Equal("application/vnd.apple.mpegurl", master.Content.Headers.ContentType!.MediaType);
    }

    [Fact]
    public async Task MasterPlaylistPrefersHevcAndFallsBackToH264()
    {
        var client = await _app.LoginAsync();
        var hevc = await client.GetStringAsync($"/Videos/{N(Movie)}/master.m3u8?VideoCodec=hevc,h264");
        Assert.Contains("hvc1.2.4.L120.90", hevc);
        Assert.DoesNotContain("avc1", hevc);
        Assert.Contains("#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\"", hevc);
        Assert.Contains("hls/v/1080-h265.m3u8?ApiKey=", hevc);

        var avc = await client.GetStringAsync($"/Videos/{N(Movie)}/master.m3u8?VideoCodec=h264&AudioStreamIndex=2");
        Assert.DoesNotContain("hvc1", avc);
        Assert.Contains("RESOLUTION=1280x720", avc);
        Assert.Contains("RESOLUTION=854x480", avc);
        Assert.Contains("NAME=\"Commentary\",LANGUAGE=\"eng\",DEFAULT=YES", avc);

        var unknown = await client.GetStringAsync($"/Videos/{N(Movie)}/master.m3u8");
        Assert.DoesNotContain("hvc1", unknown);

        var capped = await client.GetStringAsync($"/Videos/{N(Movie)}/master.m3u8?VideoCodec=h264&MaxStreamingBitrate=1500000");
        Assert.Contains("RESOLUTION=854x480", capped);
        Assert.DoesNotContain("RESOLUTION=1280x720", capped);

        var below = await client.GetStringAsync($"/Videos/{N(Movie)}/master.m3u8?VideoCodec=hevc&MaxStreamingBitrate=1000");
        Assert.Contains("RESOLUTION=1920x1080", below);
    }

    [Fact]
    public async Task MediaPlaylistsPointAtPresignedFiles()
    {
        var client = await _app.LoginAsync();
        var text = await client.GetStringAsync($"/Videos/{N(Movie)}/hls/v/720-h264.m3u8");
        var sha = new string('0', 63) + "1";
        Assert.Contains($"#EXT-X-MAP:URI=\"https://s3.test/bucket/media/{sha}/video/720-h264.mp4?X-Amz-Signature=sig\",BYTERANGE=\"800@0\"", text);
        Assert.Contains($"\nhttps://s3.test/bucket/media/{sha}/video/720-h264.mp4?X-Amz-Signature=sig\n", text);

        var audio = await client.GetStringAsync($"/Videos/{N(Movie)}/hls/a/1.m3u8");
        Assert.Contains($"media/{sha}/audio/1.mp4", audio);

        var vtt = await client.GetStringAsync($"/Videos/{N(Movie)}/{N(Movie)}/Subtitles/3/0/Stream.vtt");
        Assert.StartsWith("WEBVTT", vtt);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync($"/Videos/{N(Movie)}/{N(Movie)}/Subtitles/1/Stream.vtt")).StatusCode);

        var tiles = await client.GetStringAsync($"/Videos/{N(Movie)}/Trickplay/320/tiles.m3u8");
        Assert.Contains("LAYOUT=10x10", tiles);
    }

    [Fact]
    public async Task ImagesAreServedFromCatalog()
    {
        var client = _app.CreateClient();
        var response = await client.GetAsync($"/Items/{N(Movie)}/Images/Primary?tag={PosterId}&maxWidth=300");
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("image/png", response.Content.Headers.ContentType!.MediaType);
        Assert.Equal(PosterBytes, await response.Content.ReadAsByteArrayAsync());
        Assert.Contains("immutable", response.Headers.CacheControl!.ToString());

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync($"/Items/{N(Movie)}/Images/Backdrop/0")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync($"/Items/{N(Movie)}/Images/Chapter/0")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync($"/Items/{N(Movie)}/Images/Logo")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync($"/Videos/{N(Movie)}/Trickplay/320/1.jpg")).StatusCode);
    }

    [Fact]
    public async Task PlayStateDrivesResumePlayedFavoritesAndNextUp()
    {
        var client = await _app.LoginAsync("guest", "guest");
        var runtime = 20L * 60 * 10_000_000;

        await client.PostAsJsonAsync("/Sessions/Playing", new { ItemId = N(Ep1), PositionTicks = 0 });
        await client.PostAsJsonAsync("/Sessions/Playing/Progress", new { ItemId = N(Ep1), PositionTicks = runtime / 2 });
        var stop = await client.PostAsJsonAsync("/Sessions/Playing/Stopped", new { ItemId = N(Ep1), PositionTicks = runtime / 2 });
        Assert.Equal(HttpStatusCode.NoContent, stop.StatusCode);

        var resume = (await client.GetJsonAsync("/UserItems/Resume?MediaTypes=Video")).Items().ToList();
        Assert.Equal(N(Ep1), Assert.Single(resume).GetProperty("Id").GetString());
        Assert.Equal(runtime / 2, resume[0].GetProperty("UserData").GetProperty("PlaybackPositionTicks").GetInt64());

        await client.PostAsJsonAsync("/Sessions/Playing/Stopped", new { ItemId = N(Ep1), PositionTicks = runtime * 95 / 100 });
        var ep1 = await client.GetJsonAsync($"/Items/{N(Ep1)}");
        Assert.True(ep1.GetProperty("UserData").GetProperty("Played").GetBoolean());
        Assert.Empty((await client.GetJsonAsync("/UserItems/Resume")).Items());

        var nextUp = (await client.GetJsonAsync("/Shows/NextUp")).Items().ToList();
        Assert.Equal(N(Ep2), Assert.Single(nextUp).GetProperty("Id").GetString());

        var fav = await client.PostAsync($"/UserFavoriteItems/{N(Movie)}", null);
        Assert.True((await fav.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("IsFavorite").GetBoolean());
        var favorites = (await client.GetJsonAsync("/Items?Recursive=true&Filters=IsFavorite")).Items().ToList();
        Assert.Equal(N(Movie), Assert.Single(favorites).GetProperty("Id").GetString());

        // Marking a series played marks every episode.
        var me = await client.GetJsonAsync("/Users/Me");
        var played = await client.PostAsync($"/Users/{me.GetProperty("Id").GetString()}/PlayedItems/{N(Series)}", null);
        Assert.True((await played.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("Played").GetBoolean());
        var unplayed = await client.GetJsonAsync($"/Items?ParentId={N(ShowLib)}&Recursive=true&IncludeItemTypes=Episode&Filters=IsUnplayed");
        Assert.Equal(0, unplayed.GetProperty("TotalRecordCount").GetInt32());

        await client.DeleteAsync($"/UserPlayedItems/{N(Series)}");
        var series = await client.GetJsonAsync($"/Items/{N(Series)}");
        Assert.Equal(3, series.GetProperty("UserData").GetProperty("UnplayedItemCount").GetInt32());

        // The admin's state is separate.
        var admin = await _app.LoginAsync();
        Assert.Empty((await admin.GetJsonAsync("/Items?Recursive=true&Filters=IsFavorite")).Items());
    }

    [Fact]
    public async Task SessionAudioPlaysThroughJellyfinPlaybackInfo()
    {
        var client = await _app.LoginAsync();
        var response = await client.PostAsJsonAsync($"/Items/{N(SessionSong)}/PlaybackInfo", new { });
        var source = (await response.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("MediaSources")[0];
        var url = source.GetProperty("TranscodingUrl").GetString()!;
        Assert.StartsWith($"/audio/{N(SessionSong)}/master.m3u8", url);
        var master = await client.GetStringAsync(url);
        Assert.Contains("CODECS=\"mp4a.40.2\"", master);
        Assert.Contains("hls/a/0.m3u8", master);
        var universal = await _app.CreateClient(new() { AllowAutoRedirect = false }).GetAsync($"/Audio/{N(SessionSong)}/universal?{url.Split('?')[1]}");
        Assert.Equal(HttpStatusCode.Redirect, universal.StatusCode);
    }

    [Fact]
    public async Task DefaultSortIsCatalogOrder()
    {
        var client = await _app.LoginAsync();
        var byDefault = (await client.GetJsonAsync($"/Items?ParentId={N(Series)}&SortBy=Default")).Items().Select(i => i.GetProperty("Name").GetString());
        Assert.Equal(["Season One", "Season Two"], byDefault);
        var byName = (await client.GetJsonAsync($"/Items?ParentId={N(Season1)}&SortBy=SortName")).Items().Select(i => i.GetProperty("Name").GetString());
        Assert.Equal(["Pilot", "Second"], byName);
        var byDate = (await client.GetJsonAsync($"/Items?ParentId={N(Season1)}&SortBy=DateCreated&SortOrder=Descending")).Items().Select(i => i.GetProperty("Name").GetString());
        Assert.Equal(["Second", "Pilot"], byDate);
    }

    [Fact]
    public async Task LatestGroupsEpisodesBySeries()
    {
        var client = await _app.LoginAsync();
        var latest = await client.GetJsonAsync($"/Items/Latest?ParentId={N(ShowLib)}");
        Assert.Equal("Series", Assert.Single(latest.EnumerateArray()).GetProperty("Type").GetString());
        var movies = await client.GetJsonAsync($"/Users/{N(Guid.Empty)}/Items/Latest?ParentId={N(MovieLib)}");
        Assert.Equal("Movie", Assert.Single(movies.EnumerateArray()).GetProperty("Type").GetString());
    }

    [Fact]
    public async Task DisplayPreferencesRoundTrip()
    {
        var client = await _app.LoginAsync();
        var defaults = await client.GetJsonAsync("/DisplayPreferences/usersettings?client=emby");
        Assert.Equal("Ascending", defaults.GetProperty("SortOrder").GetString());
        var body = new { Id = "usersettings", SortBy = "SortName", SortOrder = "Descending", CustomPrefs = new Dictionary<string, string> { ["x"] = "1" } };
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsJsonAsync("/DisplayPreferences/usersettings?client=emby", body)).StatusCode);
        var saved = await client.GetJsonAsync("/DisplayPreferences/usersettings?client=emby");
        Assert.Equal("Descending", saved.GetProperty("SortOrder").GetString());
    }

    [Fact]
    public async Task DoushaApiShowsFullSessionContent()
    {
        var client = await _app.LoginAsync();
        var version = await client.GetJsonAsync("/dousha/v1/catalog/version");
        Assert.Equal("1", version.GetProperty("version").GetString());

        var libs = (await client.GetJsonAsync("/dousha/v1/libraries")).EnumerateArray().ToList();
        Assert.Equal(N(MovieLib), libs[0].GetProperty("id").GetString());
        Assert.Equal("Video", libs[0].GetProperty("category").GetString());

        var children = (await client.GetJsonAsync($"/dousha/v1/items/{N(Season1)}/children")).GetProperty("items").EnumerateArray().ToList();
        Assert.Equal(["Video", "Image", "Video", "Audio"], children.Select(c => c.GetProperty("kind").GetString()));
        var photo = children[1];
        Assert.Equal(PosterId, photo.GetProperty("images")[0].GetProperty("imageId").GetString());
        Assert.Equal(400, photo.GetProperty("width").GetInt32());

        var onlyImages = (await client.GetJsonAsync($"/dousha/v1/items/{N(Season1)}/children?kinds=Image")).GetProperty("items").EnumerateArray();
        Assert.Single(onlyImages);

        var token = client.DefaultRequestHeaders.GetValues("Authorization").First().Split("Token=\"")[1].TrimEnd('"');
        var image = await _app.CreateClient().GetAsync($"/dousha/v1/images/{PosterId}?api_key={token}");
        Assert.Equal(HttpStatusCode.OK, image.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await _app.CreateClient().GetAsync($"/dousha/v1/images/{PosterId}")).StatusCode);

        var movie = await client.GetJsonAsync($"/dousha/v1/items/{N(Movie)}");
        Assert.Equal("出品年份", movie.GetProperty("extra")[1].GetProperty("name").GetString());
        Assert.Equal("2023", movie.GetProperty("extra")[1].GetProperty("value").GetString());

        var media = await client.GetJsonAsync($"/dousha/v1/items/{N(Movie)}/media");
        Assert.Contains("/master.m3u8", media.GetProperty("masterUrl").GetString());
        Assert.Equal(2, media.GetProperty("audio").GetArrayLength());
        Assert.Equal(3, media.GetProperty("subtitles")[0].GetProperty("index").GetInt32());
        Assert.Equal(2, media.GetProperty("trickplay")[0].GetProperty("tiles").GetArrayLength());
    }
}

public sealed class CatalogPublishTests : IDisposable
{
    private readonly TestApp _app = new();

    [Fact]
    public async Task UploadSwapsCatalogAndRejectsBadInput()
    {
        var admin = await _app.LoginAsync();
        var guest = await _app.LoginAsync("guest", "guest");

        var file = Path.Combine(_app.DataDir, "next.db");
        CatalogFixture.Create(file, version: "42");
        var bytes = await File.ReadAllBytesAsync(file);

        var forbidden = await guest.PostAsync("/dousha/v1/catalog", new ByteArrayContent(bytes));
        Assert.Equal(HttpStatusCode.Forbidden, forbidden.StatusCode);

        var garbage = await admin.PostAsync("/dousha/v1/catalog", new ByteArrayContent("not a database"u8.ToArray()));
        Assert.Equal(HttpStatusCode.BadRequest, garbage.StatusCode);
        Assert.Equal("1", (await admin.GetJsonAsync("/dousha/v1/catalog/version")).GetProperty("version").GetString());

        // Static API key, raw body.
        var anon = _app.CreateClient();
        anon.DefaultRequestHeaders.Add("X-Emby-Token", TestApp.ApiKey);
        var ok = await anon.PostAsync("/dousha/v1/catalog", new ByteArrayContent(bytes));
        Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        Assert.Equal("42", (await admin.GetJsonAsync("/dousha/v1/catalog/version")).GetProperty("version").GetString());
        Assert.Equal(2, (await admin.GetJsonAsync("/UserViews")).Items().Count());

        // Multipart works too.
        CatalogFixture.Create(file, version: "43");
        using var form = new MultipartFormDataContent { { new ByteArrayContent(await File.ReadAllBytesAsync(file)), "file", "catalog.db" } };
        Assert.Equal(HttpStatusCode.OK, (await admin.PostAsync("/dousha/v1/catalog", form)).StatusCode);
        Assert.Equal("43", (await admin.GetJsonAsync("/dousha/v1/catalog/version")).GetProperty("version").GetString());
    }

    public void Dispose() => _app.Dispose();
}

public sealed class StartupWizardTests : IDisposable
{
    private readonly TestApp _app = new WizardTestApp();

    [Fact]
    public async Task WizardCreatesFirstAdminOnce()
    {
        var client = _app.CreateClient();

        // Only the non-admin guest is seeded, so the wizard is open.
        Assert.False((await client.GetJsonAsync("/System/Info/Public")).GetProperty("StartupWizardCompleted").GetBoolean());
        Assert.Equal("admin", (await client.GetJsonAsync("/Startup/User")).GetProperty("Name").GetString());

        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsJsonAsync("/Startup/User", new { Name = "boss", Password = "pw" })).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.PostAsync("/Startup/Complete", null)).StatusCode);
        Assert.True((await client.GetJsonAsync("/System/Info/Public")).GetProperty("StartupWizardCompleted").GetBoolean());
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/Startup/User", new { Name = "evil", Password = "x" })).StatusCode);

        var boss = await _app.LoginAsync("boss", "pw");
        Assert.True((await boss.GetJsonAsync("/Users/Me")).GetProperty("Policy").GetProperty("IsAdministrator").GetBoolean());
    }

    public void Dispose() => _app.Dispose();
}
