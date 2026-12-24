using System;
using System.IO;
using MediaBrowser.Common.Configuration;
using Microsoft.Data.Sqlite;

namespace Jellyfin.Dousha;

/// <summary>Our own SQLite file next to Jellyfin's database; each part creates its tables with CREATE TABLE IF NOT EXISTS.</summary>
public sealed class DoushaDatabase
{
    private readonly string _connectionString;

    public DoushaDatabase(IApplicationPaths paths)
        : this(Path.Combine(paths.DataPath, "dousha", "dousha.db"))
    {
    }

    internal DoushaDatabase(string file)
    {
        Directory = Path.GetDirectoryName(file) ?? throw new ArgumentException("No directory", nameof(file));
        System.IO.Directory.CreateDirectory(Directory);
        _connectionString = new SqliteConnectionStringBuilder { DataSource = file, DefaultTimeout = 30 }.ToString();
        using var connection = Open();
        Execute(connection, "PRAGMA journal_mode=WAL");
    }

    /// <summary>Gets the folder for our files.</summary>
    public string Directory { get; }

    public SqliteConnection Open()
    {
        var connection = new SqliteConnection(_connectionString);
        connection.Open();
        return connection;
    }

    public static int Execute(SqliteConnection connection, string sql, SqliteTransaction? transaction = null, params (string Name, object? Value)[] values)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        foreach (var (name, value) in values)
        {
            command.Parameters.AddWithValue(name, value ?? DBNull.Value);
        }

        return command.ExecuteNonQuery();
    }
}
