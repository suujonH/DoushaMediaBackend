using System;
using System.IO;
using System.Text.Json;
using Jellyfin.Dousha.Sync;
using Microsoft.Data.Sqlite;
using Xunit;

namespace Jellyfin.Dousha.Tests.Sync;

public sealed class SyncStoreTests : IDisposable
{
    private readonly string _directory = Path.Combine(Path.GetTempPath(), "dousha-tests", Guid.NewGuid().ToString("N"));
    private readonly SyncStore _store;
    private long _now = 1_000_000;

    public SyncStoreTests()
    {
        _store = new SyncStore(new DoushaDatabase(Path.Combine(_directory, "dousha.db"))) { Clock = () => _now };
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        Directory.Delete(_directory, true);
    }

    [Fact]
    public void Lease_is_exclusive_until_it_expires()
    {
        var first = _store.AcquireLease("a", null);
        Assert.Equal(first.Token, _store.AcquireLease("a", first.Token).Token);
        var conflict = Assert.Throws<SyncException>(() => _store.AcquireLease("b", null));
        Assert.Equal(409, conflict.Status);
        Assert.Equal("a", conflict.Extra!["holder"]);

        _now += SyncStore.LeaseMs - 1;
        _store.RequireLease(first.Token);
        _now += SyncStore.LeaseMs;
        Assert.Equal(409, Assert.Throws<SyncException>(() => _store.RequireLease(first.Token)).Status);
        Assert.NotEqual(first.Token, _store.AcquireLease("b", null).Token);
    }

    [Fact]
    public void Push_applies_rows_and_refuses_gaps()
    {
        var applied = 0;
        _store.Applied += (_, _) => applied++;

        Assert.Equal((true, 3L), _store.Push(0, 3, Parse("""
            [{"table":"Library","key":["l1"],"op":"U","row":{"Id":"l1","Name":"A","SortOrder":1}},
             {"table":"ItemImage","key":["i","Primary",0],"op":"U","row":{"ItemId":"i","Type":"Primary","Ordinal":0,"Sha256":"s","Side":640}}]
            """)));
        Assert.Equal((false, 3L), _store.Push(2, 4, Parse("[]")));
        Assert.Equal(640L, _store.ReadAll()["ItemImage"][0]["Side"]);

        _store.Push(3, 4, Parse("""[{"table":"Library","key":["l1"],"op":"D","row":null}]"""));
        Assert.Empty(_store.ReadAll()["Library"]);
        Assert.Equal(2, applied);
    }

    [Fact]
    public void Bad_changes_apply_nothing()
    {
        Assert.Equal(400, Assert.Throws<SyncException>(() => _store.Push(0, 1, Parse("""
            [{"table":"Library","key":["l1"],"op":"U","row":{"Id":"l1"}},{"table":"Nope","key":["x"],"op":"D"}]
            """))).Status);
        Assert.Empty(_store.ReadAll()["Library"]);
    }

    [Fact]
    public void Snapshot_swaps_only_with_the_last_part()
    {
        _store.Push(0, 1, Parse("""[{"table":"Library","key":["old"],"op":"U","row":{"Id":"old"}}]"""));

        Assert.Equal(1, _store.Snapshot(0, false, 9, Parse("""{"Library":[{"Id":"new"}]}""")));
        Assert.Equal("old", _store.ReadAll()["Library"][0]["Id"]);
        Assert.Throws<SyncException>(() => _store.Snapshot(2, true, 9, Parse("{}")));
        Assert.Equal(9, _store.Snapshot(1, true, 9, Parse("""{"LibraryImage":[{"LibraryId":"new","Type":"Primary","Ordinal":0,"Sha256":"s"}]}""")));

        var rows = _store.ReadAll();
        Assert.Equal("new", Assert.Single(rows["Library"])["Id"]);
        Assert.Single(rows["LibraryImage"]);
        Assert.Equal(SyncTables.SchemaVersion, _store.AcquireLease("a", null).SchemaVersion);
    }

    [Fact]
    public void Config_keeps_keys_only_for_backend_storages()
    {
        var config = ConfigStore.Parse(Parse("""
            {"storages":[
              {"id":"s3","kind":"S3","bucket":"b","endpoint":"https://host/","accessMode":"Backend","isDefaultStreaming":true,"accessKeyId":"k","secretAccessKey":"x"},
              {"id":"r2","kind":"R2","bucket":"b","accessMode":"Worker","isDefaultStreaming":true,"accessKeyId":"k","secretAccessKey":"x"},
              {"id":"none","kind":"S3","bucket":"b","accessMode":"None"}],
             "workers":[],"worker":{"url":"https://w/","secret":"q"},"libraries":[{"id":"L","imageStorageId":"r2"}]}
            """));

        Assert.Equal(2, config.Storages.Count);
        Assert.Equal(("host", "us-east-1", "k"), (config.Storages[0].Endpoint, config.Storages[0].Region, config.Storages[0].AccessKeyId));
        Assert.Equal(("s3.us-east-1.amazonaws.com", null, false), (config.Storages[1].Endpoint, config.Storages[1].AccessKeyId, config.Storages[1].IsDefault));
        Assert.Equal("https://w", config.Worker!.Url);
        Assert.Equal("r2", config.LibraryImageStorages["l"]);

        var database = new DoushaDatabase(Path.Combine(_directory, "dousha.db"));
        new ConfigStore(database).Save(config);
        Assert.Equal("x", new ConfigStore(database).Current.Find("S3")!.SecretAccessKey);
    }

    private static JsonElement Parse(string json) => JsonDocument.Parse(json).RootElement;
}
