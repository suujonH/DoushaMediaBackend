using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Dousha.Access;

public sealed record RevokedPrefix(string StorageId, string Prefix);

/// <summary>Body of POST /admin/v1/revoke.</summary>
public sealed record Revocation(IReadOnlyList<string> Tickets, IReadOnlyList<string> UserIds, IReadOnlyList<RevokedPrefix> Prefixes, bool All)
{
    public static readonly Revocation Nothing = new([], [], [], false);
}

/// <summary>The durable revoke queue, plus the memory of recently written grants that revokes invalidate.</summary>
public sealed class AccessRevoker : IAccessRevoker, IDisposable
{
    private static readonly TimeSpan _recentFor = TimeSpan.FromHours(1);

    private readonly DoushaDatabase _database;
    private readonly TicketStore _tickets;
    private readonly TimeProvider _time;
    private readonly Lock _lock = new();
    private readonly Dictionary<(string Ticket, string StorageId, string Prefix), DateTimeOffset> _recent = new();
    private readonly SemaphoreSlim _signal = new(0, 1);
    private long _epoch;

    public AccessRevoker(DoushaDatabase database, TicketStore tickets, TimeProvider? time = null)
    {
        _database = database;
        _tickets = tickets;
        _time = time ?? TimeProvider.System;
        using var connection = _database.Open();
        DoushaDatabase.Execute(connection, "CREATE TABLE IF NOT EXISTS Dousha_Revoke (Id INTEGER PRIMARY KEY AUTOINCREMENT, Body TEXT NOT NULL)");
    }

    /// <summary>Gets a number that changes with every revoke; a grant written across a change is suspect.</summary>
    public long Epoch => Interlocked.Read(ref _epoch);

    public void RevokeUser(Guid userId)
        => Enqueue(Revocation.Nothing with { UserIds = [userId.ToString("N", CultureInfo.InvariantCulture)] });

    public void RevokePrefix(string storageId, string prefix)
        => Enqueue(Revocation.Nothing with { Prefixes = [new RevokedPrefix(storageId, prefix)] });

    public void RevokeAll() => Enqueue(Revocation.Nothing with { All = true });

    public void RevokeTicket(string ticket) => Enqueue(Revocation.Nothing with { Tickets = [ticket] });

    public void RevokeToken(string accessToken)
    {
        var tickets = _tickets.RemoveToken(accessToken);
        if (tickets.Count == 0)
        {
            Invalidate();
            return;
        }

        // Not through Enqueue: these may have been the last tickets.
        Store(Revocation.Nothing with { Tickets = tickets });
        Invalidate();
    }

    public void UserDeleted(Guid userId)
    {
        RevokeUser(userId);
        _tickets.RemoveUser(userId);
    }

    /// <summary>Drops the memory of written grants and wakes the sender.</summary>
    public void Invalidate()
    {
        lock (_lock)
        {
            Interlocked.Increment(ref _epoch);
            _recent.Clear();
        }

        Wake();
    }

    public bool IsRecent(string ticket, string storageId, string prefix)
    {
        lock (_lock)
        {
            return _recent.TryGetValue((ticket, storageId, prefix), out var at) && _time.GetUtcNow() - at < _recentFor;
        }
    }

    /// <summary>Remembers a written grant unless a revoke happened since <paramref name="epoch"/> was read.</summary>
    public bool Remember(string ticket, string storageId, string prefix, long epoch)
    {
        lock (_lock)
        {
            if (epoch != _epoch)
            {
                return false;
            }

            if (_recent.Count >= 10000)
            {
                _recent.Clear();
            }

            _recent[(ticket, storageId, prefix)] = _time.GetUtcNow();
            return true;
        }
    }

    public (long Id, Revocation Body)? Peek()
    {
        using var connection = _database.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT Id, Body FROM Dousha_Revoke ORDER BY Id LIMIT 1";
        using var reader = command.ExecuteReader();
        return reader.Read() ? (reader.GetInt64(0), JsonSerializer.Deserialize<Revocation>(reader.GetString(1))!) : null;
    }

    public void Remove(long id)
    {
        using var connection = _database.Open();
        DoushaDatabase.Execute(connection, "DELETE FROM Dousha_Revoke WHERE Id = $id", null, ("$id", id));
    }

    public Task WaitAsync(TimeSpan timeout, CancellationToken cancellationToken) => _signal.WaitAsync(timeout, cancellationToken);

    public void Dispose() => _signal.Dispose();

    private void Enqueue(Revocation revocation)
    {
        // Without any ticket no grant was ever written, so there is nothing to withdraw.
        if (_tickets.Any())
        {
            Store(revocation);
        }

        Invalidate();
    }

    private void Store(Revocation revocation)
    {
        using var connection = _database.Open();
        DoushaDatabase.Execute(connection, "INSERT INTO Dousha_Revoke (Body) VALUES ($body)", null, ("$body", JsonSerializer.Serialize(revocation)));
    }

    private void Wake()
    {
        lock (_lock)
        {
            if (_signal.CurrentCount == 0)
            {
                _signal.Release();
            }
        }
    }
}
