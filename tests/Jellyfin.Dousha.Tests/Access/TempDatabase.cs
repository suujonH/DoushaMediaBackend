using System;
using System.IO;
using MediaBrowser.Common.Configuration;
using Moq;

namespace Jellyfin.Dousha.Tests.Access;

internal sealed class TempDatabase : IDisposable
{
    private readonly string _directory = Path.Combine(Path.GetTempPath(), "dousha-test-" + Guid.NewGuid().ToString("N"));

    public TempDatabase()
    {
        Database = new DoushaDatabase(Mock.Of<IApplicationPaths>(p => p.DataPath == _directory));
    }

    public DoushaDatabase Database { get; }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        Directory.Delete(_directory, true);
    }
}
