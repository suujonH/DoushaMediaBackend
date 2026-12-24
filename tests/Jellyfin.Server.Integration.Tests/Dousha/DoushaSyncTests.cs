using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Dousha;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Security;
using MediaBrowser.Model.Entities;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace Jellyfin.Server.Integration.Tests.Dousha;

public sealed class DoushaSyncTests
{
    private const string Lib = "10000000-0000-0000-0000-000000000001";
    private const string Lib2 = "10000000-0000-0000-0000-000000000002";

    // A 1x1 PNG.
    private static readonly byte[] _png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==");

    [Fact]
    public async Task Pushed_rows_become_a_library_that_scans_leave_alone()
    {
        var token = TestContext.Current.CancellationToken;
        var fakes = new Fakes();
        using var factory = new Factory(fakes);
        using var client = factory.CreateClient();
        var services = factory.Services;

        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("admin/v1/users", token)).StatusCode);
        using (var scope = services.CreateScope())
        {
            var keys = scope.ServiceProvider.GetRequiredService<IAuthenticationManager>();
            await keys.CreateApiKey("manager");
            client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", (await keys.GetApiKeys())[0].AccessToken);
        }

        var lease = await Send(client, HttpMethod.Post, "sync/v1/lease", new { centerId = "test" });
        var leaseToken = lease.GetProperty("token").GetString();
        Assert.Equal(HttpStatusCode.Conflict, (await client.PostAsJsonAsync("sync/v1/lease", new { centerId = "other" }, token)).StatusCode);
        await Send(client, HttpMethod.Put, "sync/v1/config", new
        {
            token = leaseToken,
            storages = new[] { new { id = "s", kind = "S3", bucket = "b", accessMode = "Backend", isDefaultStreaming = true } },
            workers = Array.Empty<object>(),
            libraries = Array.Empty<object>()
        });
        await Send(client, HttpMethod.Post, "sync/v1/snapshot", new { token = leaseToken, part = 0, last = true, upToSeq = 1, tables = Tables() });

        var libraryManager = services.GetRequiredService<ILibraryManager>();
        var index = services.GetRequiredService<IMediaIndex>();
        var items = await Until(() => Ours(libraryManager), i => i.Count == 4 && i.All(x => x.HasImage(ImageType.Primary) || x.Name != "Film"));
        var byName = items.ToDictionary(i => i.Name);
        var film = byName["Film"];
        var episode = (MediaBrowser.Controller.Entities.TV.Episode)byName["E"];
        Assert.Equal((BaseItemKind.Movie, 2024, TimeSpan.FromMinutes(1).Ticks), (film.GetBaseItemKind(), film.ProductionYear, film.RunTimeTicks));
        Assert.Equal((byName["Show"].Id, byName["Season"].Id, 5, 2), (episode.SeriesId, episode.SeasonId, episode.IndexNumber, episode.ParentIndexNumber));
        Assert.Equal([MediaStreamType.Video, MediaStreamType.Audio, MediaStreamType.Subtitle], film.GetMediaStreams().Select(s => s.Type));
        await Until(() => film.GetMediaStreams()[2].Path, File.Exists);
        Assert.Equal("Intro", Assert.Single(services.GetRequiredService<IChapterManager>().GetChapters(film.Id)).Name);
        Assert.Equal("Somebody", Assert.Single(libraryManager.GetPeople(film)).Name);
        Assert.Equal("media/x/", index.Find(film.Id)!.Prefix);
        var folder = libraryManager.GetVirtualFolders().Single();
        Assert.Equal(("Same", null), (folder.Name, folder.CollectionType));
        Assert.Equal(folder.ItemId, libraryManager.GetCollectionFolders(film).Single().Id.ToString("N"));

        var userData = services.GetRequiredService<IUserDataManager>();
        var user = services.GetRequiredService<IUserManager>();
        var created = await Send(client, HttpMethod.Post, "admin/v1/users", new { name = "viewer", password = "pw" });
        var viewer = user.GetUserById(Guid.Parse(created.GetProperty("id").GetString()!))!;
        var data = userData.GetUserData(viewer, film)!;
        data.Played = true;
        userData.SaveUserData(viewer, film, data, UserDataSaveReason.TogglePlayed, token);

        // Scan and manual refresh keep everything.
        await ((Emby.Server.Implementations.Library.LibraryManager)libraryManager).ValidateMediaLibraryInternal(new Progress<double>(), token);
        var refresh = new MetadataRefreshOptions(new DirectoryService(services.GetRequiredService<MediaBrowser.Model.IO.IFileSystem>()))
        {
            MetadataRefreshMode = MetadataRefreshMode.FullRefresh,
            ReplaceAllMetadata = true,
            ReplaceAllImages = true
        };
        foreach (var item in Ours(libraryManager))
        {
            await services.GetRequiredService<IProviderManager>().RefreshFullItem(item, refresh, token);
        }

        Assert.Equal(4, Ours(libraryManager).Count);
        Assert.Equal("Film", libraryManager.GetItemById(film.Id)!.Name);
        Assert.Empty(fakes.Revoked);

        // Rename, a second library with the same name, and a move with a new rating.
        await Send(client, HttpMethod.Post, "sync/v1/push", new
        {
            token = leaseToken,
            baseSeq = 1,
            upToSeq = 2,
            changes = new object[]
            {
                Change("Library", Lib2, new { Id = Lib2, Name = "Same", SortOrder = 1 }),
                Change("Item", Id(4), Item(4, null, "Collection", "Film", Lib2, "R"))
            }
        });
        await Until(() => libraryManager.GetVirtualFolders(), f => f.Count == 2);
        await Until(() => index.Find(film.Id) is not null && fakes.Revoked.Contains("s:media/x/"), x => x);
        var moved = await Until(() => libraryManager.GetItemById(film.Id), i => i is not null && libraryManager.GetCollectionFolders(i).FirstOrDefault()?.Name == "Same 2");
        // Loaded from the database, not the cached instance.
        var reloaded = libraryManager.GetItemList(new InternalItemsQuery { ItemIds = [moved!.Id] }).Single();
        Assert.True(userData.GetUserData(viewer, reloaded)!.Played);

        // The type follows the content; a renamed library keeps its items.
        await Until(
            () => libraryManager.GetVirtualFolders().ToDictionary(f => f.Name, f => f.CollectionType),
            f => f["Same"] == CollectionTypeOptions.tvshows && f["Same 2"] == CollectionTypeOptions.movies);
        await Send(client, HttpMethod.Post, "sync/v1/push", new
        {
            token = leaseToken,
            baseSeq = 2,
            upToSeq = 3,
            changes = new object[] { Change("Library", Lib2, new { Id = Lib2, Name = "Other: films", SortOrder = 1 }) }
        });
        var renamed = await Until(
            () => libraryManager.GetVirtualFolders().FirstOrDefault(f => f.Name == "Other  films"),
            f => f?.ItemId is not null);
        await Until(
            () => libraryManager.GetCollectionFolders(libraryManager.GetItemById(film.Id)!).Select(f => f.Id.ToString("N")).ToList(),
            l => l.Count == 1 && l[0] == renamed!.ItemId);

        await Send(client, HttpMethod.Post, "admin/v1/users", new { name = "boss", password = "pw", isAdmin = true });
        var id = created.GetProperty("id").GetString();
        await Send(client, HttpMethod.Put, "admin/v1/users/" + id, new { name = "watcher", password = "other", isAdmin = false });
        Assert.Contains("watcher", await client.GetStringAsync("admin/v1/users", token), StringComparison.Ordinal);
        Assert.True((await client.DeleteAsync("admin/v1/users/" + id, token)).IsSuccessStatusCode);
        var admin = user.GetUsers().Single();
        Assert.Equal(HttpStatusCode.Conflict, (await client.DeleteAsync("admin/v1/users/" + admin.Id, token)).StatusCode);

        // Removing everything removes items and libraries.
        await Send(client, HttpMethod.Post, "sync/v1/snapshot", new { token = leaseToken, part = 0, last = true, upToSeq = 4, tables = new { } });
        await Until(() => libraryManager.GetVirtualFolders(), f => f.Count == 0);
        await Until(() => Ours(libraryManager), i => i.Count == 0);
        await Until(() => libraryManager.GetUserRootFolder().Children.OfType<CollectionFolder>().Count(), c => c == 0);
        Assert.Null(index.Find(film.Id));
    }

    private static List<BaseItem> Ours(ILibraryManager libraryManager)
        => libraryManager.GetItemList(new InternalItemsQuery
        {
            IncludeItemTypes = [BaseItemKind.Movie, BaseItemKind.Series, BaseItemKind.Season, BaseItemKind.Episode, BaseItemKind.Folder]
        }).Where(i => DoushaPath.Is(i.Path)).ToList();

    private static async Task<T> Until<T>(Func<T> read, Func<T, bool> done)
    {
        var value = read();
        for (var i = 0; i < 300 && !done(value); i++)
        {
            await Task.Delay(100, TestContext.Current.CancellationToken);
            value = read();
        }

        Assert.True(done(value), "Timed out");
        return value;
    }

    private static async Task<JsonElement> Send(HttpClient client, HttpMethod method, string url, object body)
    {
        using var request = new HttpRequestMessage(method, url) { Content = JsonContent.Create(body, body.GetType(), options: new JsonSerializerOptions()) };
        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
        var text = await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);
        Assert.True(response.IsSuccessStatusCode, $"{url}: {(int)response.StatusCode} {text}");
        return JsonDocument.Parse(text).RootElement;
    }

    private static string Id(int n) => new Guid(n, 0, 0, new byte[8]).ToString();

    private static object Item(int id, int? parent, string kind, string name, string library = Lib, string? rating = null) => new
    {
        Id = Id(id),
        LibraryId = library,
        ParentId = parent is { } p ? Id(p) : null,
        Kind = kind,
        Name = name,
        SortOrder = 5,
        Number = kind == "Session" ? 2 : (int?)null,
        Year = 2024,
        OfficialRating = rating,
        Genres = """["Drama"]""",
        People = """[{"name":"Somebody","type":"Actor"}]""",
        DateCreated = 1_700_000_000_000
    };

    private static object Change(string table, string key, object row) => new { table, key = new[] { key }, op = "U", row };

    private static object Tables()
    {
        var videos = new[] { 3, 5 };
        return new
        {
            Library = new[] { new { Id = Lib, Name = "Same", SortOrder = 0 } },
            Item = new[]
            {
                Item(1, null, "Collection", "Show"), Item(2, 1, "Session", "Season"), Item(3, 2, "Video", "E"),
                Item(4, null, "Collection", "Film"), Item(5, 4, "Video", "file")
            },
            ItemFile = videos.Select(v => new { ItemId = Id(v), Role = "Source", Sha256 = "sha" + v }),
            File = videos.Select(v => new { Sha256 = "sha" + v, OutputId = "o" + v }),
            Chapter = new[] { new { Sha256 = "sha5", ChapterIndex = 0, Start = 1000, Tags = """{"title":"Intro"}""" } },
            ItemImage = new[] { new { ItemId = Id(4), Type = "Primary", Ordinal = 0, Sha256 = "poster" } },
            LibraryImage = new[] { new { LibraryId = Lib, Type = "Primary", Ordinal = 0, Sha256 = "cover" } },
            TranscodeOutput = videos.Select(v => new
            {
                Id = "o" + v,
                Prefix = v == 5 ? "media/x" : "media/y",
                Manifest = """
                    {"durationMs":60000,"video":[{"id":"1080","codec":"h264","width":1920,"height":1080,"bitRate":2}],
                     "audio":[{"trackIndex":0,"codec":"aac","channels":2}],
                     "subtitles":[{"trackIndex":0,"format":"webvtt","key":"media/x/s.vtt"}]}
                    """
            })
        };
    }

    private sealed class Fakes : IObjectReader, IAccessRevoker
    {
        public ConcurrentBag<string> Revoked { get; } = new();

        public Task<Stream?> OpenAsync(StorageConfig storage, string key, CancellationToken cancellationToken)
            => Task.FromResult<Stream?>(new MemoryStream(_png));

        public void RevokeUser(Guid userId)
        {
        }

        public void RevokePrefix(string storageId, string prefix) => Revoked.Add(storageId + ":" + prefix);

        public void RevokeAll()
        {
        }
    }

    private sealed class Factory(Fakes fakes) : JellyfinApplicationFactory
    {
        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            base.ConfigureWebHost(builder);
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<IObjectReader>();
                services.RemoveAll<IAccessRevoker>();
                services.AddSingleton<IObjectReader>(fakes);
                services.AddSingleton<IAccessRevoker>(fakes);
            });
        }
    }
}
