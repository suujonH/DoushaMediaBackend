using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;

namespace DoushaMediaBackend.Catalog;

/// <summary>
/// Holds the current catalog snapshot and replaces it atomically when a new catalog.db is published.
/// </summary>
public sealed class CatalogStore
{
    private readonly ILogger<CatalogStore> _logger;
    private readonly SemaphoreSlim _swapLock = new(1, 1);
    private volatile CatalogSnapshot _current = CatalogSnapshot.Empty;

    public CatalogStore(IOptions<DoushaOptions> options, ILogger<CatalogStore> logger)
    {
        _logger = logger;
        var dir = options.Value.ResolveDataDir();
        Directory.CreateDirectory(dir);
        CatalogPath = Path.Combine(dir, "catalog.db");
        if (File.Exists(CatalogPath))
        {
            try
            {
                _current = CatalogSnapshot.Load(CatalogPath);
                _logger.LogInformation("Catalog {Version} loaded: {Count} items", _current.Version, _current.Items.Count);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Could not load {Path}; serving an empty catalog", CatalogPath);
            }
        }
        else
        {
            _logger.LogWarning("No catalog at {Path}; publish one with POST /dousha/v1/catalog", CatalogPath);
        }
    }

    public string CatalogPath { get; }

    public CatalogSnapshot Current => _current;

    /// <summary>Writes the uploaded catalog next to the live one, validates it, then swaps it in.</summary>
    public async Task<CatalogSnapshot> ReplaceAsync(Stream content, CancellationToken ct)
    {
        await _swapLock.WaitAsync(ct);
        var temp = CatalogPath + ".upload";
        try
        {
            await using (var file = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16, useAsync: true))
            {
                await content.CopyToAsync(file, ct);
            }

            NormalizeJournal(temp);
            var loaded = CatalogSnapshot.Load(temp);

            // Retry the move a few times: on Windows a reader may briefly hold the old file open.
            for (var attempt = 0; ; attempt++)
            {
                try
                {
                    File.Move(temp, CatalogPath, overwrite: true);
                    break;
                }
                catch (IOException) when (attempt < 20)
                {
                    await Task.Delay(100, ct);
                }
            }

            _current = CatalogSnapshot.Load(CatalogPath);
            _logger.LogInformation("Catalog {Version} published: {Count} items", loaded.Version, loaded.Items.Count);
            return _current;
        }
        finally
        {
            if (File.Exists(temp))
            {
                try { File.Delete(temp); } catch (IOException) { }
            }

            _swapLock.Release();
        }
    }

    // A WAL-mode file uploaded alone cannot be read reliably; switch the copy to rollback journal mode.
    private static void NormalizeJournal(string path)
    {
        try
        {
            using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadWrite, Pooling = false }.ToString());
            conn.Open();
            using var cmd = conn.CreateCommand();
            cmd.CommandText = "PRAGMA journal_mode=DELETE";
            cmd.ExecuteNonQuery();
        }
        catch (SqliteException ex)
        {
            throw new InvalidDataException("not a SQLite database: " + ex.Message, ex);
        }
    }
}
